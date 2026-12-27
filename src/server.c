#define _POSIX_C_SOURCE 200809L
#include "accounts.h"
#include <curl/curl.h>
#include "statement.h"
#include <event2/event.h>
#include <event2/http.h>
#include <event2/buffer.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <fcntl.h>
#include <unistd.h>

#define ORDER_IMPORT_BYTES (32u * 1024u * 1024u)

typedef struct {
    sqlite3 *db;
    char *page;
    const char *page_path;
    char host[270],origin[280];
} App;
static void send_response(struct evhttp_request *r,int status,const char *type,const char *body){
    struct evkeyvalq *headers=evhttp_request_get_output_headers(r);
    evhttp_add_header(headers,"Content-Type",type);
    evhttp_add_header(headers,"Cache-Control","no-store");
    evhttp_add_header(headers,"Referrer-Policy","no-referrer");
    evhttp_add_header(headers,"X-Content-Type-Options","nosniff");
    evhttp_add_header(headers,"Content-Security-Policy","frame-ancestors 'none'");
    evhttp_add_header(headers,"Cross-Origin-Resource-Policy","same-origin");
    struct evbuffer *out=evbuffer_new();
    if(!out){evhttp_send_error(r,500,NULL);return;}
    evbuffer_add(out,body,strlen(body));
    evhttp_send_reply(r,status,NULL,out);
    evbuffer_free(out);
}
static void fail(struct evhttp_request *r,int status){
    send_response(r,status,"application/json","{\"ok\":false}");
}
// Serve the optional OCR runtime from beside index.html. Only these files are
// public. libevent streams them from disk, even on a small router.
static void ocr_asset(struct evhttp_request *r,const App *app,const char *path){
    static const char *files[]={
        "/ocr/tesseract.min.js","/ocr/worker.min.js","/ocr/tesseract-core-lstm.js",
        "/ocr/tesseract-core-lstm.wasm","/ocr/eng.traineddata.gz",NULL
    };
    size_t i=0;
    while(files[i]&&strcmp(files[i],path))++i;
    if(!files[i]){fail(r,404);return;}
    const char *slash=strrchr(app->page_path,'/');
    size_t prefix=slash?(size_t)(slash+1-app->page_path):0;
    char *file=malloc(prefix+strlen(path));
    if(!file){fail(r,500);return;}
    memcpy(file,app->page_path,prefix);
    strcpy(file+prefix,path+1);
    FILE *asset=fopen(file,"rb");
    free(file);
    if(!asset){fail(r,404);return;}
    struct evbuffer *out=evbuffer_new();
    unsigned char chunk[16384];
    size_t n;
    bool ok=out!=NULL;
    while(ok&&(n=fread(chunk,1,sizeof chunk,asset))!=0)
        ok=evbuffer_add(out,chunk,n)==0;
    ok=ok&&!ferror(asset);
    fclose(asset);
    if(!ok){
        if(out)evbuffer_free(out);
        fail(r,500);return;
    }
    struct evkeyvalq *headers=evhttp_request_get_output_headers(r);
    evhttp_add_header(headers,"Content-Type",strstr(path,".js")?"text/javascript":
                      strstr(path,".wasm")?"application/wasm":"application/octet-stream");
    evhttp_add_header(headers,"Cache-Control","private, max-age=86400");
    evhttp_add_header(headers,"X-Content-Type-Options","nosniff");
    evhttp_add_header(headers,"Cross-Origin-Resource-Policy","same-origin");
    evhttp_add_header(headers,"Content-Security-Policy","default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'");
    evhttp_send_reply(r,200,NULL,out);
    evbuffer_free(out);
}
static void respond(struct evhttp_request *r,int status,json_t *response){
    if(status!=200){json_decref(response);fail(r,status);return;}
    char *payload=json_dumps(response,JSON_COMPACT);
    json_decref(response);
    if(payload)send_response(r,200,"application/json; charset=utf-8",payload);
    else fail(r,500);
    free(payload);
}
static void private_api(struct evhttp_request *r,App *app,sqlite3 *db,const Account *account){
    const char *path=evhttp_request_get_uri(r);
    struct evkeyvalq *headers=evhttp_request_get_input_headers(r);
    const char *type=evhttp_find_header(headers,"Content-Type");
    enum evhttp_cmd_type method=evhttp_request_get_command(r);
    bool reconcile=!strcmp(path,"/api/bank");
    bool statement=reconcile||!strcmp(path,"/api/statement");
    bool importing=!strcmp(path,"/api/orders");
    bool people=!strcmp(path,"/api/people");
    bool remove=!strcmp(path,"/api/remove");
    bool refund=!strcmp(path,"/api/refund");
    bool loads=!strcmp(path,"/api/loads");
    bool arrivals=!strcmp(path,"/api/arrivals");
    bool parcels=!strcmp(path,"/api/parcels");
    bool manual=!strcmp(path,"/api/manual");
    bool link=!strcmp(path,"/api/link"),ai=!strncmp(path,"/api/ai/",8);
    bool translation=!strcmp(path,"/api/translation");
    bool registration=!strcmp(path,"/api/registration");
    bool posting=link||ai||translation||people||remove||refund||importing||loads||arrivals||parcels||manual||registration;
    if(!strcmp(path,"/api/pdd")&&method!=EVHTTP_REQ_GET){fail(r,405);return;}
    if(!statement&&!posting&&strcmp(path,"/api/pdd")&&strcmp(path,"/api/state")){fail(r,404);return;}

    json_t *response=NULL;
    int status;
    if(!strcmp(path,"/api/pdd")&&method==EVHTTP_REQ_GET){
        status=read_pdd(db,&response);
        if(status==200){
            const char *id;json_t *item;
            json_t *aliases=json_object();
            json_object_foreach(response,id,item){
                const char *stage=json_string_value(json_object_get(item,"stage"));
                if(stage&&!strcmp(stage,"refunded"))json_object_set_new(item,"refunded",json_true());
                json_object_del(item,"titleRu");json_object_del(item,"variantRu");
                json_object_del(item,"goodsId");json_object_del(item,"skuId");json_object_del(item,"stage");
                // The extension looks up the commercial ID even after the
                // first box was removed. Never recreate the order in SQLite.
                if(market_id(id)&&id[35]){
                    json_t *line=json_object_getn(response,id,35);
                    if(!line)line=json_object_getn(aliases,id,35);
                    if(!line)json_object_setn_new(aliases,id,35,json_copy(item));
                    else if(json_is_true(json_object_get(item,"refresh")))json_object_set_new(line,"refresh",json_true());
                }
            }
            json_object_update(response,aliases);json_decref(aliases);
        }
    }else if(statement){
        if(method!=EVHTTP_REQ_POST){fail(r,405);return;}
        if(!type||strcmp(type,"application/pdf")){fail(r,415);return;}
        struct evbuffer *buf=evhttp_request_get_input_buffer(r);
        size_t length=evbuffer_get_length(buf);
        status=cny_preview(evbuffer_pullup(buf,-1),length,&response);
        if(reconcile&&status==200){
            json_t *preview=response;
            response=NULL;
            status=import_statement(db,preview,evhttp_find_header(headers,"X-Cargo-Version"),&response);
            json_decref(preview);
        }
    }else if(!posting&&method==EVHTTP_REQ_GET){
        status=read_state(db,&response);
        if(status==200){
            json_t *info=account_info(account);
            ai_info(app->db,account,info);
            if(account->root&&getenv("CARGO_UPDATE_STATUS"))json_object_set_new(info,"updates",json_true());
            json_object_set_new(response,"account",info);
        }
    }else if(method==(posting?EVHTTP_REQ_POST:EVHTTP_REQ_PUT)){
        if(!type||strcmp(type,"application/json")){fail(r,415);return;}
        struct evbuffer *buf=evhttp_request_get_input_buffer(r);
        size_t length=evbuffer_get_length(buf);
        if(length>((importing||manual)?ORDER_IMPORT_BYTES:1024u*1024u)){fail(r,413);return;}
        const char *body=(const char *)evbuffer_pullup(buf,-1);
        json_t *input=body?json_loadb(body,length,JSON_REJECT_DUPLICATES,NULL):NULL;
        if(!json_is_object(input)){json_decref(input);fail(r,400);return;}
        status=registration?set_registration(app->db,account,input,&response):
               link?personal_link(db,account,input,&response):
               ai?ai_request(app->db,db,account,path+8,input,&response):
               translation?save_translation(db,input,&response):
               arrivals?scan_arrival(db,input,&response):
               parcels?update_parcel(db,input,&response):
               manual?save_manual(db,input,&response):
               loads?update_loads(db,input,&response):
               people?update_person(db,input,&response):
               remove?remove_record(db,input,&response):
               refund?allocate_refund(db,input,&response):
               importing?import_orders(db,input,&response):update_state(db,input,&response);
        json_decref(input);
    }else{fail(r,405);return;}
    respond(r,status,response);
}

// The launcher owns the destination URL and platform. The browser can only
// confirm the exact version currently offered to the superadministrator.
static void updates(struct evhttp_request *r,enum evhttp_cmd_type method,const char *type){
    const char *path=getenv("CARGO_UPDATE_STATUS");
    const char *request=getenv("CARGO_UPDATE_REQUEST");
    json_t *info=path?json_load_file(path,JSON_REJECT_DUPLICATES,NULL):NULL;
    if(!json_is_object(info)){json_decref(info);fail(r,503);return;}
    if(method==EVHTTP_REQ_GET){respond(r,200,info);return;}
    int status=403;
    if(method!=EVHTTP_REQ_POST){status=405;goto done;}
    if(!request||!json_is_true(json_object_get(info,"installable")))goto done;
    if(!type||strcmp(type,"application/json")){status=415;goto done;}
    struct evbuffer *buf=evhttp_request_get_input_buffer(r);
    size_t n=evbuffer_get_length(buf);
    if(!n||n>128){status=400;goto done;}
    json_t *in=json_loadb((char *)evbuffer_pullup(buf,-1),n,JSON_REJECT_DUPLICATES,NULL);
    json_t *latest=json_object_get(info,"latest");
    bool valid=json_is_string(latest)&&json_equal(latest,json_object_get(in,"version"));
    json_decref(in);
    if(!valid){status=409;goto done;}
    FILE *f=fopen(request,"wbx");
    if(!f){status=409;goto done;}
    bool wrote=fputs(json_string_value(latest),f)>=0;
    status=fclose(f)==0&&wrote?200:500;
done:
    respond(r,status,info);
}

static void route(struct evhttp_request *r,void *arg){
    App *app=arg;
    const char *path=evhttp_request_get_uri(r);
    struct evkeyvalq *headers=evhttp_request_get_input_headers(r);
    const char *host=evhttp_find_header(headers,"Host");
    const char *origin=evhttp_find_header(headers,"Origin");
    const char *client=evhttp_find_header(headers,"X-Cargo");
    const char *type=evhttp_find_header(headers,"Content-Type");
    enum evhttp_cmd_type method=evhttp_request_get_command(r);
    const char *proxy=getenv("CARGO_PROXY_IP");
    if(proxy){
        char *peer=NULL;
        ev_uint16_t port=0;
        evhttp_connection_get_peer(evhttp_request_get_connection(r),&peer,&port);
        if(!peer||(strcmp(peer,proxy)&&strcmp(peer,"127.0.0.1"))){fail(r,403);return;}
    }
    if(!host||!path||strcmp(host,app->host)){fail(r,403);return;}
    // The extension only needs the protocol version, never a copy of the shipment.
    bool health=method==EVHTTP_REQ_GET && !strcmp(path,"/api/health");
    if(origin && strcmp(origin,app->origin) && !(health && (!strncmp(origin,"moz-extension://",16)||!strncmp(origin,"chrome-extension://",19)))){
        fail(r,403);return;
    }
    if(health){
        send_response(r,200,"application/json","{\"service\":\"cargo-xxl\",\"protocol\":1,\"imports\":[\"dewu\"]}");
        return;
    }
    if(method==EVHTTP_REQ_GET && !strcmp(path,"/")){
        send_response(r,200,"text/html; charset=utf-8",app->page);
        return;
    }
    if(method==EVHTTP_REQ_GET && !strncmp(path,"/ocr/",5)){
        ocr_asset(r,app,path);return;
    }
    if(!client||strcmp(client,"8777")){fail(r,403);return;}
    if(strncmp(path,"/api/",5)){fail(r,404);return;}
    const char *op=path+5;
    if((!strcmp(op,"setup")&&existing_only())||(!strcmp(op,"register")&&!registration_open(app->db))){
        fail(r,403);return;
    }
    bool report=!strcmp(op,"report");
    if(report||!strcmp(op,"login")||!strcmp(op,"logout")||!strcmp(op,"register")||!strcmp(op,"setup")){
        if(method!=EVHTTP_REQ_POST){fail(r,405);return;}
        if(!type||strcmp(type,"application/json")){fail(r,415);return;}
        struct evbuffer *buf=evhttp_request_get_input_buffer(r);
        size_t length=evbuffer_get_length(buf);
        if(!length||length>4096){fail(r,400);return;}
        json_t *in=json_loadb((const char *)evbuffer_pullup(buf,-1),length,JSON_REJECT_DUPLICATES,NULL),*out=NULL;
        if(!json_is_object(in)){json_decref(in);fail(r,400);return;}
        int status=report?personal_report(app->db,in,&out):account_access(app->db,r,op,in,&out);
        json_decref(in);respond(r,status,out);return;
    }
    Account account={0};
    if(!session_account(app->db,r,&account)){
        bool setup=!existing_only()&&setup_needed(app->db);
        send_response(r,401,"application/json",setup?"{\"setup\":true}":
                      registration_open(app->db)?"{\"setup\":false}":"{\"setup\":false,\"closed\":true}");return;
    }
    const char *space=evhttp_find_header(headers,"X-Cargo-Space");
    if((space||method!=EVHTTP_REQ_GET)&&(!space||strcmp(space,account.space))){fail(r,403);return;}
    if(!strcmp(op,"updates")){
        if(!account.root){fail(r,403);return;}
        updates(r,method,type);
        return;
    }
    sqlite3 *db=workspace(app->db,&account,false);
    if(!db){fail(r,503);return;}
    private_api(r,app,db,&account);
    if(db!=app->db)sqlite3_close(db);
}

#ifndef _WIN32
static void shutdown_signal(evutil_socket_t fd,short events,void *arg){
    (void)fd;(void)events;
    event_base_loopexit(arg,NULL);
}
#endif
static char *load_page(const char *file){
    FILE *f=fopen(file,"rb");
    if(!f)return NULL;
    char *p=NULL;
    if(fseek(f,0,SEEK_END)==0){
        long n=ftell(f);
        if(n>0&&n<=2000000){
            rewind(f);p=malloc((size_t)n+1);
            if(p&&fread(p,1,(size_t)n,f)==(size_t)n)p[n]=0;
            else{free(p);p=NULL;}
        }
    }
    fclose(f);
    return p;
}
#ifndef _WIN32
// Operator-only, local stdin. The database must already be initialized.
// Use the very same parser, revision gate and transaction as POST /api/bank.
static int import_pdf(const char *file,const char *revision){
    const size_t limit=4u*1024u*1024u;
    unsigned char *pdf=malloc(limit+1);
    if(!pdf)return 1;
    size_t n=fread(pdf,1,limit+1,stdin);
    json_t *preview=NULL,*result=NULL;
    int status=ferror(stdin)?400:cny_preview(pdf,n,&preview);
    free(pdf);
    sqlite3 *db=NULL;
    if(status==200){
        status=500;
        if(sqlite3_open_v2(file,&db,SQLITE_OPEN_READWRITE,NULL)==SQLITE_OK&&
           sqlite3_exec(db,"PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;",NULL,NULL,NULL)==SQLITE_OK){
            sqlite3_busy_timeout(db,1200);
            status=import_statement(db,preview,revision,&result);
        }
    }
    sqlite3_close(db);
    if(status==200){json_dumpf(result,stdout,JSON_COMPACT);putchar('\n');}
    else fprintf(stderr,"Statement import failed (%d).\n",status);
    json_decref(preview);json_decref(result);
    return status==200?0:1;
}
#endif
int main(int argc,char **argv){
#ifndef _WIN32
    if(argc==4&&!strcmp(argv[1],"--import-statement")){
        umask(0077);
        return import_pdf(argv[2],argv[3]);
    }
#endif
    if(argc!=4){fprintf(stderr,"Usage: cargo <database> <index.html> <port>\n");return 2;}
    char *end=NULL;
    long port=strtol(argv[3],&end,10);
    if(*end||port<1024||port>65535)return 2;
#ifdef _WIN32
    WSADATA wsa;
    if(WSAStartup(MAKEWORD(2,2),&wsa))return 1;
#else
    umask(0077);
    signal(SIGPIPE,SIG_IGN);
#endif
    App app={0};
    snprintf(app.host,sizeof app.host,"127.0.0.1:%ld",port);
    snprintf(app.origin,sizeof app.origin,"http://%s",app.host);
    const char *external=getenv("CARGO_ORIGIN");
    if(external){
        const char *host=!strncmp(external,"https://",8)?external+8:
                         !strncmp(external,"http://",7)?external+7:NULL;
        if(!host||!*host||strlen(host)>=sizeof app.host||strpbrk(host,"/\\@?# \r\n"))return 2;
        snprintf(app.host,sizeof app.host,"%s",host);
        snprintf(app.origin,sizeof app.origin,"%s",external);
    }
    app.page_path=argv[2];
    app.page=load_page(argv[2]);
    if(!app.page){fprintf(stderr,"Cannot open UI file.\n");return 1;}
    if(sqlite3_open_v2(argv[1],&app.db,SQLITE_OPEN_READWRITE,NULL)!=SQLITE_OK){
        fprintf(stderr,"Cannot open database. Start the supplied launcher.\n");return 1;
    }
    sqlite3_busy_timeout(app.db,1200);
    if(sqlite3_exec(app.db,"PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL;",NULL,NULL,NULL)!=SQLITE_OK)return 1;
    if(curl_global_init(CURL_GLOBAL_DEFAULT)!=CURLE_OK||accounts_init(app.db)!=200||ai_key_init(app.db)!=200||init_store(app.db)!=200){fprintf(stderr,"Cannot initialize Cargo XXL tables.\n");sqlite3_close(app.db);return 1;}
    json_t *check=NULL;
    if(read_state(app.db,&check)!=200){fprintf(stderr,"Cannot read shipment.\n");return 1;}
    json_decref(check);
    struct event_base *base=event_base_new();
    if(!base)return 1;
    struct evhttp *server=evhttp_new(base);
    if(!server)return 1;
    evhttp_set_timeout(server,15);
    evhttp_set_max_headers_size(server,16384);
    evhttp_set_max_body_size(server,ORDER_IMPORT_BYTES);
    evhttp_set_allowed_methods(server,EVHTTP_REQ_GET|EVHTTP_REQ_PUT|EVHTTP_REQ_POST);
    evhttp_set_gencb(server,route,&app);
    const char *bind_addr=getenv("CARGO_BIND");
    if(evhttp_bind_socket(server,bind_addr?bind_addr:"127.0.0.1",(uint16_t)port)){
        fprintf(stderr,"Could not listen on %s\n",app.host);return 1;
    }
#ifndef _WIN32
    struct event *term=evsignal_new(base,SIGTERM,shutdown_signal,base);
    struct event *interrupt=evsignal_new(base,SIGINT,shutdown_signal,base);
    if(!term||!interrupt||event_add(term,NULL)||event_add(interrupt,NULL))return 1;
#endif
    printf("Cargo XXL   %s/\n",app.origin);fflush(stdout);
    int status=event_base_dispatch(base);
#ifndef _WIN32
    event_free(interrupt);event_free(term);
#endif
    evhttp_free(server);event_base_free(base);
    sqlite3_close(app.db);free(app.page);
    return status<0?1:0;
}
