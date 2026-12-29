#define _POSIX_C_SOURCE 200809L
#include "requests.h"
#include <curl/curl.h>
#include "statement.h"
#include "timing.h"
#include <event2/event.h>
#include <event2/http.h>
#include <event2/buffer.h>
#include <zstd.h>
#ifdef __GLIBC__
#include <malloc.h>
#endif
#include <signal.h>
#include <stddef.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <fcntl.h>
#include <unistd.h>
#ifdef _WIN32
#include <io.h>
#else
#include <netinet/in.h>
#include <netinet/tcp.h>
#endif

#define ORDER_IMPORT_BYTES (32u * 1024u * 1024u)

// Only this worker's synchronous /api/orders parser uses this space. Its
// input tree never escapes the request. The acknowledgement and any other
// JSON built after parsing use ordinary allocations, including on errors.
typedef struct {
    unsigned char *data;
    size_t used,capacity;
    bool parsing;
#ifdef CARGO_SERVER_TIMING
    size_t calls;
#endif
} InputPool;
static thread_local InputPool input_pool;
static void *json_allocate(size_t bytes){
#ifdef CARGO_SERVER_TIMING
    profile_json.calls++;
    profile_json.bytes+=bytes;
#endif
    if(input_pool.parsing&&bytes){
        const size_t alignment=alignof(max_align_t);
        size_t start=(input_pool.used+alignment-1)/alignment*alignment;
        if(start<=input_pool.capacity&&bytes<=input_pool.capacity-start){
            input_pool.used=start+bytes;
#ifdef CARGO_SERVER_TIMING
            input_pool.calls++;
#endif
            return input_pool.data+start;
        }
    }
    return malloc(bytes);
}
static void json_release(void *ptr){
    if(!input_pool.data||(uintptr_t)ptr-(uintptr_t)input_pool.data>=input_pool.capacity)free(ptr);
}

// Only the local profiling binary exposes timings and source locations.
#ifdef CARGO_SERVER_TIMING
#include <time.h>
#include "profile-sql.h"
static thread_local Request *profile_request;
static thread_local struct evhttp_request *profile_socket;
static double profile_origin;
// Count bytes requested by Jansson on this thread. Nested phases take
// differences without resetting their parent or inspecting user data.
thread_local ProfileJson profile_json;
thread_local size_t profile_workspace;
bool profile_call_cpu;
static void json_usage(char *details,size_t capacity,ProfileJson stats){
    if(!stats.calls)return;
    size_t used=strlen(details);
    snprintf(details+used,capacity-used," json=%zu/%zu",stats.calls,stats.bytes);
}
double profile_milliseconds(void){
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC,&t);
    return (double)t.tv_sec*1000+(double)t.tv_nsec/1000000;
}
double profile_thread_ms(void){
#ifdef CLOCK_THREAD_CPUTIME_ID
    struct timespec t;
    if(clock_gettime(CLOCK_THREAD_CPUTIME_ID,&t)==0)
        return (double)t.tv_sec*1000+(double)t.tv_nsec/1000000;
#endif
    return -1;
}
static void format_metric(char *metric,size_t capacity,const char *name,double elapsed,
                          const char *file,int line,const char *caller,const char *details){
    const char *worker=profile_request?profile_request->worker:"network";
    snprintf(metric,capacity,"%s;dur=%.4f;desc=\"%s:%d %s%s worker=%s\"",name,elapsed,file,line,caller,details,worker);
}
static void emit_metric(const char *name,double elapsed,const char *file,int line,const char *caller,
                        const char *details){
    Request *r=profile_request;
    if(r&&!r->http){
        // Startup has no HTTP response or fixed header budget. Stream each
        // workspace as we visit it without retaining the whole profile.
        format_metric(r->metrics[0],sizeof r->metrics[0],name,elapsed,file,line,caller,details);
        fputs(r->count++?",":"Startup-Timing: ",stdout);
        if(profile_workspace)printf("workspace%zu.",profile_workspace);
        fputs(r->metrics[0],stdout);
    }else if(r){
        if(r->count<sizeof r->metrics/sizeof *r->metrics)
            format_metric(r->metrics[r->count++],sizeof r->metrics[0],name,elapsed,file,line,caller,details);
    }else if(profile_socket){
        char metric[sizeof r->metrics[0]];
        format_metric(metric,sizeof metric,name,elapsed,file,line,caller,details);
        evhttp_add_header(evhttp_request_get_output_headers(profile_socket),"Server-Timing",metric);
    }
}
void profile_add_pages(ProfileCalls *total,sqlite3 *db,ProfilePages before){
    ProfilePages delta=profile_page_delta(profile_pages(db),before);
    // Cache occupancy is a gauge. Report the first and last sample, never
    // the sum of retained pages across calls on the same connection.
    if(!total->measured)total->cache_before=before.cache_bytes;
    total->pages.cache_bytes=delta.cache_bytes;
    total->measured=true;
    total->pages.hits+=delta.hits;
    total->pages.misses+=delta.misses;
    total->pages.writes+=delta.writes;
    total->pages.spills+=delta.spills;
}
static void emit_calls(const char *name,const ProfileCalls *total,const ProfileScript *script){
    if(!total->calls)return;
    char details[208];
    if(total->measured){
        ProfilePages p=total->pages;
        snprintf(details,sizeof details," calls=%zu pages=%u/%u/%u/%u cache=%u/%u",
                 total->calls,p.hits,p.misses,p.writes,p.spills,total->cache_before,p.cache_bytes);
    }else snprintf(details,sizeof details," calls=%zu",total->calls);
    if((profile_call_cpu||script)&&!total->cpu_missing){
        size_t used=strlen(details);
        snprintf(details+used,sizeof details-used," cpu=%.4f",total->cpu);
    }
    json_usage(details,sizeof details,total->json);
    if(script){
        const sqlite3_int64 *counters=script->counters;
        const ProfileSpan *peak=&script->longest;
        size_t used=strlen(details);
        snprintf(details+used,sizeof details-used," vm=%lld/%lld/%lld/%lld longest=%d/%.4f/%.4f",
                 (long long)counters[0],(long long)counters[1],(long long)counters[2],(long long)counters[3],
                 script->longest_line,peak->start-profile_origin,peak->ms);
        if(peak->cpu>=0){
            used=strlen(details);
            snprintf(details+used,sizeof details-used,"/%.4f",peak->cpu);
        }
    }
    emit_metric(name,total->ms,total->file,total->line,total->caller,details);
}
void profile_calls(const char *name,const ProfileCalls *total){
    emit_calls(name,total,NULL);
}

// sqlite3_exec finalizes each statement internally. Sample its counters
// in the PROFILE callback without issuing SQL or inspecting bindings.
static int script_event(unsigned event,void *context,void *statement,void *unused){
    (void)unused;
    ProfileScript *s=context;
    sqlite3_stmt *st=statement;
    if(event==SQLITE_TRACE_STMT&&!s->active){
        const char *sql=sqlite3_sql(st);
        const char *pos=sql?strstr(s->cursor,sql):NULL;
        if(!pos)return 0; // the preliminary matchable.sql probe
        const char *tag=strstr(sql,"-- profile ");
        s->current_line=s->line+source_line(s->cursor,sql_start(pos))-1;
        if(tag&&tag<sql_start(sql)){
            tag+=sizeof "-- profile "-1;
            size_t len=strspn(tag,"abcdefghijklmnopqrstuvwxyz_");
            if(!len||len>=sizeof s->name)return 0;
            emit_calls(s->name,&s->total,s);
            s->total=(ProfileCalls){.file=s->total.file,.caller=s->total.caller,.line=s->current_line};
            memset(s->counters,0,sizeof s->counters);
            memcpy(s->name,tag,len);
            s->name[len]=0;
        }
        const char *end=pos+strlen(sql);
        s->line+=source_line(s->cursor,end)-1;
        s->cursor=end;
        if(!s->name[0])return 0;
        s->active=st;
        s->before=profile_pages(sqlite3_db_handle(st));
        s->start=profile_milliseconds();
        s->cpu=profile_thread_ms();
    }else if(event==SQLITE_TRACE_PROFILE&&s->active==st){
        ProfileSpan span=profile_span(s->start,s->cpu);
        if(!s->total.calls||span.ms>s->longest.ms){
            s->longest=span;
            s->longest_line=s->current_line;
        }
        if(span.cpu<0)s->total.cpu_missing=true;
        else s->total.cpu+=span.cpu;
        s->total.ms+=span.ms;
        s->total.calls++;
        profile_add_pages(&s->total,sqlite3_db_handle(st),s->before);
        s->counters[0]+=sqlite3_stmt_status(st,SQLITE_STMTSTATUS_VM_STEP,0);
        s->counters[1]+=sqlite3_stmt_status(st,SQLITE_STMTSTATUS_FULLSCAN_STEP,0);
        s->counters[2]+=sqlite3_stmt_status(st,SQLITE_STMTSTATUS_SORT,0);
        s->counters[3]+=sqlite3_stmt_status(st,SQLITE_STMTSTATUS_AUTOINDEX,0);
        s->active=NULL;
    }
    return 0;
}
void profile_script_begin(ProfileScript *s,sqlite3 *db){
    sqlite3_trace_v2(db,SQLITE_TRACE_STMT|SQLITE_TRACE_PROFILE,script_event,s);
}
void profile_script_end(ProfileScript *s,sqlite3 *db){
    sqlite3_trace_v2(db,0,NULL,NULL);
    emit_calls(s->name,&s->total,s);
}
// Only contiguous intervals have a start. Cursor steps alternate with
// row processing and batches may span unrelated work.
static void phase_time(char *details,size_t capacity,double start){
    if(start<0)return;
    size_t used=strlen(details);
    snprintf(details+used,capacity-used," at=%.4f",start-profile_origin);
}
// Both CPU samples must be inside the wall interval, even if sampling
// the thread clock itself is delayed.
ProfileSpan profile_span(double start,double cpu_start){
    double cpu=cpu_start<0?-1:profile_thread_ms();
    return (ProfileSpan){start,profile_milliseconds()-start,cpu_start>=0&&cpu>=cpu_start?cpu-cpu_start:-1,-1,NULL};
}
void profile_phase(const char *name,ProfileSpan span,const char *file,int line,const char *caller,
                   sqlite3 *db,ProfilePages before,ProfileJson json_before){
    char details[192]="";
    if(db){
        ProfilePages delta=profile_page_delta(profile_pages(db),before);
        snprintf(details,sizeof details," pages=%u/%u/%u/%u cache=%u/%u mutex=%d",delta.hits,delta.misses,
                 delta.writes,delta.spills,before.cache_bytes,delta.cache_bytes,sqlite3_db_mutex(db)!=NULL);
    }
    if(span.cpu>=0){
        size_t used=strlen(details);
        snprintf(details+used,sizeof details-used," cpu=%.4f",span.cpu);
    }
    json_usage(details,sizeof details,(ProfileJson){profile_json.calls-json_before.calls,profile_json.bytes-json_before.bytes});
    if(span.rows>=0){
        size_t used=strlen(details);
        snprintf(details+used,sizeof details-used," rows=%lld",(long long)span.rows);
    }
    if(span.statement){
        // sqlite3_reset preserves these counters across requests. Consume
        // each delta on the connection's owning thread before reuse.
        sqlite3_stmt *st=span.statement;
        size_t used=strlen(details);
        snprintf(details+used,sizeof details-used," vm=%d/%d/%d/%d",
                 sqlite3_stmt_status(st,SQLITE_STMTSTATUS_VM_STEP,1),
                 sqlite3_stmt_status(st,SQLITE_STMTSTATUS_FULLSCAN_STEP,1),
                 sqlite3_stmt_status(st,SQLITE_STMTSTATUS_SORT,1),
                 sqlite3_stmt_status(st,SQLITE_STMTSTATUS_AUTOINDEX,1));
    }
    if(input_pool.data&&!strcmp(name,"parse_input")){
        size_t used=strlen(details);
        snprintf(details+used,sizeof details-used," pool=%zu/%zu/%zu",input_pool.calls,input_pool.used,input_pool.capacity);
    }
    phase_time(details,sizeof details,span.start);
    emit_metric(name,span.ms,file,line,caller,details);
}
void profile_cursor_end(ProfileCursor *c,sqlite3 *db,const char *file,const char *caller){
    // Sample the thread clock twice per loop. Per-row system calls would
    // distort short SQLite steps. Only the complete loop has a start time.
    ProfileSpan loop=profile_span(c->start,c->cpu);
    ProfileSpan sql={-1,c->sql,-1,c->rows,c->statement};
    profile_phase(c->selection,sql,file,c->line,caller,db,c->pages,profile_json);
    char details[160]="";
    json_usage(details,sizeof details,(ProfileJson){profile_json.calls-c->json.calls,profile_json.bytes-c->json.bytes});
    size_t used=strlen(details);
    snprintf(details+used,sizeof details-used," rows=%lld",(long long)c->rows);
    used=strlen(details);
    snprintf(details+used,sizeof details-used," cursor=%s/%.4f",c->selection,loop.start-profile_origin);
    if(loop.cpu>=0){
        used=strlen(details);
        snprintf(details+used,sizeof details-used,"/%.4f",loop.cpu);
    }
    emit_metric(c->packing,loop.ms-c->sql,file,c->line,caller,details);
}
#ifdef __linux__
static long long cpu_us(struct timeval value){
    return value.tv_sec*1000000LL+value.tv_usec;
}
void profile_process(const char *name,double start,const char *file,int line,const char *caller,
                     int pid,int exit_code,const struct rusage *usage){
    double elapsed=profile_milliseconds()-start;
    char details[144];
    snprintf(details,sizeof details," process=%d/%lld/%lld/%ld/%d",pid,cpu_us(usage->ru_utime),
             cpu_us(usage->ru_stime),usage->ru_maxrss,exit_code);
    phase_time(details,sizeof details,start);
    emit_metric(name,elapsed,file,line,caller,details);
}
#endif
#endif

typedef struct {
    Requests *pool;
    char *page;
    Payload *packed_page;
    const char *page_path;
    char page_tag[37];
    char host[270],origin[280];
} App;
// A worker can invalidate its cache while the event loop still has old
// replies queued. Each cache slot and each pending reply holds one reference.
struct Payload {
    char *body;
    size_t length,original_length; // original_length is zero for uncompressed data
    atomic_uint refs,weak;
};
static Payload *payload_bytes(char *body,size_t length,size_t original_length){
    if(!body)return NULL;
    Payload *p=malloc(sizeof *p);
    if(!p){free(body);return NULL;}
    p->body=body;
    p->length=length;
    p->original_length=original_length;
    atomic_init(&p->refs,1);
    // All owners of the body collectively hold one reference to the
    // control block. An observing reader can hold another without the body.
    atomic_init(&p->weak,1);
    return p;
}
static Payload *payload_new(char *body){
    return body?payload_bytes(body,strlen(body),0):NULL;
}
enum { snapshot_limit=8*1024*1024 };
static Payload *compress_zstd(const Payload *raw,int level){
    // Let the proxy handle incompressible bodies and outputs too large
    // for the cache. Never retain a worst-case allocation as a small entry.
    size_t cap=raw->length>snapshot_limit?snapshot_limit:raw->length-1;
    char *buf=malloc(cap);
    if(!buf)return NULL;
    size_t n=ZSTD_compress(buf,cap,raw->body,raw->length,level);
    if(ZSTD_isError(n)||!n){free(buf);return NULL;}
    char *packed=realloc(buf,n);
    if(!packed){free(buf);return NULL;}
    return payload_bytes(packed,n,raw->length);
}
static Payload *decompress_zstd(const Payload *packed){
    // The limit comes from our own previously encoded response. No client
    // input or frame header can determine the size of this allocation.
    size_t bytes=packed->original_length;
    char *buf=malloc(bytes);
    if(!buf)return NULL;
    size_t n=ZSTD_decompress(buf,bytes,packed->body,packed->length);
    if(ZSTD_isError(n)||n!=bytes){free(buf);return NULL;}
    return payload_bytes(buf,n,0);
}
static Payload *retain(Payload *p){
    atomic_fetch_add_explicit(&p->refs,1,memory_order_relaxed);
    return p;
}
static void release_weak(Payload *p){
    if(p&&atomic_fetch_sub_explicit(&p->weak,1,memory_order_acq_rel)==1)free(p);
}
static void release(Payload *p){
    if(p&&atomic_fetch_sub_explicit(&p->refs,1,memory_order_acq_rel)==1){
        free(p->body);
        release_weak(p);
    }
}
static void observe_stream(Payload **slot,Payload *p){
    atomic_fetch_add_explicit(&p->weak,1,memory_order_relaxed);
    release_weak(*slot);
    *slot=p;
}
// Only this worker accesses the slot. The network loop may concurrently
// finish or cancel the last transfer. Never resurrect a released body.
static Payload *share_stream(Payload **slot,bool state){
    Payload *p=*slot;
#ifdef CARGO_SERVER_TIMING
    double start=profile_milliseconds(),cpu=profile_thread_ms();
#else
    (void)state;
#endif
    unsigned refs=atomic_load_explicit(&p->refs,memory_order_relaxed);
    while(refs){
        if(atomic_compare_exchange_weak_explicit(&p->refs,&refs,refs+1,memory_order_acquire,memory_order_relaxed)){
#ifdef CARGO_SERVER_TIMING
            profile_phase(state?"share_state":"share_pdd",profile_span(start,cpu),__FILE__,__LINE__,__func__,
                          NULL,(ProfilePages){0},profile_json);
#endif
            return p;
        }
    }
    release_weak(p);
    *slot=NULL;
    return NULL;
}
static void discard_slot(SnapshotSlot *slot){
    release(slot->saved);
    release_weak(slot->sending);
    *slot=(SnapshotSlot){0};
}
static void discard_snapshots(WorkspaceCache *cache){
    for(int i=0;i<SNAPSHOT_COUNT;++i)discard_slot(&cache->slots[i]);
}
static void discard_state(WorkspaceCache *cache){
    discard_slot(&cache->slots[JSON_STATE]);
    discard_slot(&cache->slots[ZSTD_STATE]);
}
// Each miss owns an empty slot. Evict lower-priority slots only when
// that will make enough room for the incoming representation.
static void cache_snapshot(WorkspaceCache *cache,Payload *payload,int key){
#ifdef CARGO_SERVER_TIMING
    double start=profile_milliseconds(),cpu=profile_thread_ms();
#endif
    size_t held=0,priority=0,released=0,bytes=payload->length;
    for(int i=0;i<SNAPSHOT_COUNT;++i){
        Payload *entry=cache->slots[i].saved;
        if(!entry)continue;
        held+=entry->length;
        if(i<key)priority+=entry->length;
    }
    bool admit=bytes<=snapshot_limit-priority;
    if(admit){
        for(int i=SNAPSHOT_COUNT-1;i>key&&held-released>snapshot_limit-bytes;--i){
            SnapshotSlot *old=&cache->slots[i];
            if(!old->saved)continue;
            released+=old->saved->length;
            observe_stream(&old->sending,old->saved);
            release(old->saved);
            old->saved=NULL;
        }
        cache->slots[key].saved=retain(payload);
    }else observe_stream(&cache->slots[key].sending,payload);
#ifdef CARGO_SERVER_TIMING
    ProfileSpan span=profile_span(start,cpu);
    char details[128],usage[40]="";
    if(span.cpu>=0)snprintf(usage,sizeof usage," cpu=%.4f",span.cpu);
    snprintf(details,sizeof details,"%s snapshot=%zu/%zu/%d/%zu",usage,bytes,held,snapshot_limit,released);
    phase_time(details,sizeof details,start);
    if(payload->original_length)emit_metric(admit?"cache_zstd":"skip_zstd",span.ms,__FILE__,__LINE__,__func__,details);
    else if(key==JSON_STATE)emit_metric(admit?"cache_state":"skip_state",span.ms,__FILE__,__LINE__,__func__,details);
    else emit_metric(admit?"cache_pdd":"skip_pdd",span.ms,__FILE__,__LINE__,__func__,details);
#endif
}
void workspace_cache_clear(WorkspaceCache *cache){
    discard_snapshots(cache);
    json_decref(cache->account_view);
    if(cache->secondary)PROFILE_PHASE(close_workspace,sqlite3_close(cache->secondary));
    *cache=(WorkspaceCache){0};
}

// A cached connection is an optimization only. Reopen through workspace()
// if the VFS cannot confirm that it still refers to the same file.
static bool check_workspace(sqlite3 *db){
    int moved=0;
    return sqlite3_get_autocommit(db)&&sqlite3_file_control(db,"main",SQLITE_FCNTL_HAS_MOVED,&moved)==SQLITE_OK&&!moved;
}

static sqlite3 *worker_workspace(sqlite3 *master,const Account *account,WorkspaceCache *cache){
    if(cache->secondary)return cache->secondary;
    sqlite3 *db=workspace(master,account,false);
    if(db){
        cache->account=account->id;
        memcpy(cache->space,account->space,sizeof cache->space);
        if(db!=master)cache->secondary=db;
    }
    return db;
}

// Unlike the master, a separate workspace has not been read by the
// authentication query. Ask its pager to check for external commits.
static int workspace_version(sqlite3 *db,uint32_t *version){
    sqlite3_stmt *st=NULL;
    int rc=sqlite3_prepare_v2(db,"PRAGMA data_version",-1,&st,NULL);
    if(rc==SQLITE_OK)rc=sqlite3_step(st);
    if(rc==SQLITE_ROW)*version=(uint32_t)sqlite3_column_int64(st,0);
    sqlite3_finalize(st);
    if(rc==SQLITE_ROW)return 200;
    return rc==SQLITE_BUSY||rc==SQLITE_LOCKED?503:500;
}
static void release_payload(const void *data,size_t length,void *arg){
    (void)data;(void)length;
    release(arg);
}
// Static text outlives all connections. Keep a payload reference in
// libevent until the last byte is sent or the client disconnects.
static void send_response(struct evhttp_request *r,int status,const char *type,const char *text,Payload *payload){
    const char *body=payload?payload->body:text;
    struct evkeyvalq *headers=evhttp_request_get_output_headers(r);
    evhttp_add_header(headers,"Content-Type",type);
    if(payload&&payload->original_length)evhttp_add_header(headers,"Content-Encoding","zstd");
    if(!evhttp_find_header(headers,"Cache-Control"))evhttp_add_header(headers,"Cache-Control","no-store");
    evhttp_add_header(headers,"Referrer-Policy","no-referrer");
    evhttp_add_header(headers,"X-Content-Type-Options","nosniff");
    evhttp_add_header(headers,"Content-Security-Policy","frame-ancestors 'none'");
    evhttp_add_header(headers,"Cross-Origin-Resource-Policy","same-origin");
    if(status==304){evhttp_send_reply(r,status,NULL,NULL);return;}
    struct evbuffer *out=evbuffer_new();
    if(!out){release(payload);evhttp_send_error(r,500,NULL);return;}
#ifdef CARGO_SERVER_TIMING
    profile_socket=r;
#endif
    int rc;
    evbuffer_ref_cleanup_cb cleanup=payload?release_payload:NULL;
    PROFILE_PHASE(evbuffer_add_reference,rc=evbuffer_add_reference(out,body,payload?payload->length:strlen(body),cleanup,payload));
#ifdef CARGO_SERVER_TIMING
    profile_socket=NULL;
#endif
    if(rc){release(payload);evbuffer_free(out);evhttp_send_error(r,500,NULL);return;}
    evhttp_send_reply(r,status,NULL,out);
    evbuffer_free(out);
}
static void fail(struct evhttp_request *r,int status){
    send_response(r,status,"application/json","{\"ok\":false}",NULL);
}
// libevent sends this buffer directly to the socket. Keep the file
// descriptor with the segment through completion or client disconnect.
static bool prepare_asset(struct evbuffer *out,int fd){
    if(!out||evbuffer_set_flags(out,EVBUFFER_FLAG_DRAINS_TO_FD)){
        close(fd);return false;
    }
    struct evbuffer_file_segment *segment=evbuffer_file_segment_new(fd,0,-1,EVBUF_FS_CLOSE_ON_FREE);
    if(!segment){close(fd);return false;}
    int rc;
    PROFILE_PHASE(evbuffer_add_file_segment,rc=evbuffer_add_file_segment(out,segment,0,-1));
    // As in evbuffer_add_file, adding a segment releases it on error.
    if(!rc)evbuffer_file_segment_free(segment);
    return rc==0;
}
// Only these files beside index.html are public.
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
#ifdef _WIN32
    int asset=_open(file,_O_RDONLY|_O_BINARY|_O_NOINHERIT);
#else
    int asset=open(file,O_RDONLY|O_CLOEXEC);
#endif
    free(file);
    if(asset<0){fail(r,404);return;}
    struct evbuffer *out=evbuffer_new();
    bool ok;
#ifdef CARGO_SERVER_TIMING
    profile_socket=r;
#endif
    PROFILE_PHASE(prepare_asset,ok=prepare_asset(out,asset));
#ifdef CARGO_SERVER_TIMING
    profile_socket=NULL;
#endif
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
static void respond(Request *r,int status,json_t *response){
    r->status=status;
    if(status!=200){json_decref(response);return;}
    if(r->method==EVHTTP_REQ_GET&&!strcmp(r->path,"/api/state")){
        PROFILE_PHASE(encode_state,r->payload=payload_new(encode_state(response)));
    }else if(r->method==EVHTTP_REQ_GET&&!strcmp(r->path,"/api/pdd")){
        PROFILE_PHASE(encode_pdd,r->payload=payload_new(encode_pdd(response)));
    }else if(!strcmp(r->path,"/api/report")){
        PROFILE_PHASE(encode_report,r->payload=payload_new(encode_report(response)));
    }else if(!strcmp(r->path,"/api/people")){
        PROFILE_PHASE(encode_people,r->payload=payload_new(encode_people(response)));
    }else{
        PROFILE_PHASE(json_dumps,r->payload=payload_new(json_dumps(response,JSON_COMPACT)));
    }
    PROFILE_PHASE(json_decref,json_decref(response));
    if(!r->payload)r->status=500;
}
static size_t read_chunk(void *dest,size_t bytes,void *input){
    int n=evbuffer_remove(input,dest,bytes);
    return n<0?(size_t)-1:(size_t)n;
}

static json_t *parse_input(Request *r,bool importing){
    // Let Jansson consume and release the detached upload as it goes.
    // Both paths reject duplicate keys and require one complete document.
    if(!r->upload)return r->body?json_loadb(r->body,r->length,JSON_REJECT_DUPLICATES,NULL):NULL;
    if(importing&&r->length>=128*1024){
        // A compact row needs about eight times its wire size after
        // alignment. Fall back to malloc if the estimate or allocation fails.
        size_t capacity=r->length<8*1024*1024?r->length*8:64*1024*1024;
        unsigned char *data=malloc(capacity);
        if(data)input_pool=(InputPool){.data=data,.capacity=capacity,.parsing=true};
    }
    json_t *input=json_load_callback(read_chunk,r->upload,JSON_REJECT_DUPLICATES,NULL);
    input_pool.parsing=false;
    return input;
}

static void release_input(json_t *input){
    // Walk the tree normally to release any allocations outside the pool.
    json_decref(input);
    free(input_pool.data);
    input_pool=(InputPool){0};
}

static json_t *page_account(sqlite3 *master,const Account *account){
    json_t *info=account_info(account);
    if(!info||!ai_info(master,account,info)||
       (account->root&&getenv("CARGO_UPDATE_STATUS")&&json_object_set_new(info,"updates",json_true()))){
        json_decref(info);
        return NULL;
    }
    return info;
}

// The startup check already built the owner's rows. Keep them within
// the normal reader budget, with the same account and revision guards.
// A miss or allocation failure here simply leaves the reader cold.
static void prime_reader(FirstReader *first,json_t *state){
    Account owner={0};
    bool active;
    PROFILE_DB_PHASE(active_owner,first->db,active=active_owner(first->db,&owner));
    if(!active)return;
    json_t *info;
    PROFILE_DB_PHASE(page_account,first->db,info=page_account(first->db,&owner));
    if(!info||json_object_set_new(state,"account",info))return;
    Payload *body;
    PROFILE_PHASE(encode_state,body=payload_new(encode_state(state)));
    if(!body)return;
    if(body->length>snapshot_limit){
        Payload *packed;
        PROFILE_PHASE(compress_initial_state,packed=compress_zstd(body,1));
        release(body);
        if(!packed)return;
        body=packed;
    }
    WorkspaceCache *cache=&first->workspace;
    cache->account=owner.id;
    memcpy(cache->space,owner.space,sizeof cache->space);
    PROFILE_PHASE(cache_snapshot,cache_snapshot(cache,body,body->original_length?ZSTD_STATE:JSON_STATE));
    release(body);
}

static void private_api(Request *r,sqlite3 *master,sqlite3 *db,const Account *account,StatementCache *cache,
                        json_t *account_view){
    const char *path=r->path,*type=r->type;
    enum evhttp_cmd_type method=r->method;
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
    if(!strcmp(path,"/api/pdd")&&method!=EVHTTP_REQ_GET){r->status=405;return;}
    if(!statement&&!posting&&strcmp(path,"/api/pdd")&&strcmp(path,"/api/state")){r->status=404;return;}

    json_t *response=NULL;
    int status;
    if(!strcmp(path,"/api/pdd")&&method==EVHTTP_REQ_GET){
        PROFILE_DB_PHASE(read_pdd,db,status=read_pdd(db,&response));
    }else if(statement){
        if(method!=EVHTTP_REQ_POST){r->status=405;return;}
        if(!type||strcmp(type,"application/pdf")){r->status=415;return;}
        size_t length=r->length;
        if(r->upload){
            PROFILE_PHASE(join_input,r->body=(const char *)evbuffer_pullup(r->upload,-1));
            if(!r->body){r->status=500;return;}
        }
        unsigned char digest[crypto_generichash_BYTES];
        bool hashed=false;
        const unsigned char *pdf=(const unsigned char *)r->body;
        if(reconcile&&pdf&&length<=4*1024*1024)
            PROFILE_PHASE(statement_digest,hashed=crypto_generichash(digest,sizeof digest,pdf,length,NULL,0)==0);
        const StatementRows *rows=NULL;
        if(hashed&&cache->rows.data&&length==cache->bytes&&!strcmp(account->space,cache->space)&&
           !sodium_memcmp(cache->digest,digest,sizeof digest)){
            PROFILE_PHASE(reuse_rows,rows=&cache->rows);
            status=200;
        }else{
            statement_cache_clear(cache);
            PROFILE_PHASE(cny_preview,status=cny_preview(r->body,length,&response));
            if(reconcile&&status==200){
                json_t *preview=response;
                response=NULL;
                PROFILE_PHASE(encode_rows,status=encode_rows(preview,r->revision,&cache->rows));
                PROFILE_PHASE(release_preview,json_decref(preview));
                rows=&cache->rows;
                if(hashed){
                    cache->bytes=length;
                    memcpy(cache->digest,digest,sizeof digest);
                    memcpy(cache->space,account->space,sizeof cache->space);
                }
            }
        }
        // A parse hit never acknowledges a write. Reopened tenant databases
        // cannot share a SQLite data version across requests.
        if(reconcile&&status==200){
            ImportVersion *prior=db==master&&hashed?&cache->imported:NULL;
            PROFILE_PHASE(import_statement,status=import_statement(db,rows,r->revision,prior,&response,&r->unchanged));
        }
    }else if(!posting&&method==EVHTTP_REQ_GET){
        const char *format=r->format;
        PROFILE_DB_PHASE(read_state,db,status=read_state(db,&response,format&&!strcmp(format,"rows-v1")));
        if(status==200){
            json_t *info=json_incref(account_view);
            if(!info)PROFILE_DB_PHASE(page_account,master,info=page_account(master,account));
            if(!info||json_object_set_new(response,"account",info))status=500;
        }
    }else if(method==(posting?EVHTTP_REQ_POST:EVHTTP_REQ_PUT)){
        if(!type||strcmp(type,"application/json")){r->status=415;return;}
        size_t length=r->length;
        if(length>((importing||manual)?ORDER_IMPORT_BYTES:1024u*1024u)){r->status=413;return;}
        json_t *input;
        PROFILE_PHASE(parse_input,input=parse_input(r,importing));
        if(!json_is_object(input))status=400;
        else if(!posting){
            PROFILE_DB_PHASE(update_state,db,status=update_state(db,input,&response));
        }else if(registration)PROFILE_PHASE(set_registration,status=set_registration(master,account,input,&response));
        else if(link)PROFILE_PHASE(personal_link,status=personal_link(db,account,input,&response));
        else if(ai)PROFILE_PHASE(ai_request,status=ai_request(master,db,account,path+8,input,&response));
        else if(translation)PROFILE_DB_PHASE(save_translation,db,status=save_translation(db,input,&response));
        else if(arrivals)PROFILE_DB_PHASE(scan_arrival,db,status=scan_arrival(db,input,&response));
        else if(parcels)PROFILE_DB_PHASE(update_parcel,db,status=update_parcel(db,input,&response));
        else if(manual)PROFILE_DB_PHASE(save_manual,db,status=save_manual(db,input,&response));
        else if(loads)PROFILE_DB_PHASE(update_loads,db,status=update_loads(db,input,&response));
        else if(people)PROFILE_DB_PHASE(update_person,db,status=update_person(db,input,&response));
        else if(remove)PROFILE_DB_PHASE(remove_record,db,status=remove_record(db,input,&response));
        else if(refund)PROFILE_DB_PHASE(allocate_refund,db,status=allocate_refund(db,input,&response));
        else PROFILE_DB_PHASE(import_orders,db,status=import_orders(db,input,&response));
        PROFILE_PHASE(release_input,release_input(input));
    }else{r->status=405;return;}
    respond(r,status,response);
}

// The launcher owns the destination URL and platform. The browser can only
// confirm the exact version currently offered to the superadministrator.
static void updates(Request *r,enum evhttp_cmd_type method,const char *type){
    const char *path=getenv("CARGO_UPDATE_STATUS");
    const char *request=getenv("CARGO_UPDATE_REQUEST");
    json_t *info=path?json_load_file(path,JSON_REJECT_DUPLICATES,NULL):NULL;
    if(!json_is_object(info)){json_decref(info);r->status=503;return;}
    if(method==EVHTTP_REQ_GET){respond(r,200,info);return;}
    int status=403;
    if(method!=EVHTTP_REQ_POST){status=405;goto done;}
    if(!request||!json_is_true(json_object_get(info,"installable")))goto done;
    if(!type||strcmp(type,"application/json")){status=415;goto done;}
    size_t n=r->length;
    if(!n||n>128){status=400;goto done;}
    json_t *in=json_loadb(r->body,n,JSON_REJECT_DUPLICATES,NULL);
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

static void route(sqlite3 *master,Request *r,WorkerCache *worker){
    const char *path=r->path,*type=r->type;
    enum evhttp_cmd_type method=r->method;
    const char *op=path+5;
    if((!strcmp(op,"setup")&&existing_only())||(!strcmp(op,"register")&&!registration_open(master))){
        r->status=403;return;
    }
    bool report=!strcmp(op,"report");
    if(report||!strcmp(op,"login")||!strcmp(op,"logout")||!strcmp(op,"register")||!strcmp(op,"setup")){
        if(method!=EVHTTP_REQ_POST){r->status=405;return;}
        if(!type||strcmp(type,"application/json")){r->status=415;return;}
        size_t length=r->length;
        if(!length||length>4096){r->status=400;return;}
        json_t *in=json_loadb(r->body,length,JSON_REJECT_DUPLICATES,NULL),*out=NULL;
        if(!json_is_object(in)){json_decref(in);r->status=400;return;}
        int status;
        if(report)PROFILE_PHASE(personal_report,status=personal_report(master,in,&out));
        else PROFILE_PHASE(account_access,status=account_access(master,&r->session,op,in,&out));
        json_decref(in);respond(r,status,out);return;
    }
    Account account={0};
    int authentication;
    PROFILE_DB_PHASE(session_account,master,authentication=session_account(master,&worker->session_lookup,&r->session,&account));
    if(authentication!=200){
        if(authentication!=401){r->status=authentication;return;}
        bool setup=!existing_only()&&setup_needed(master);
        r->status=401;r->challenge=setup?"{\"setup\":true}":
                      registration_open(master)?"{\"setup\":false}":"{\"setup\":false,\"closed\":true}";return;
    }
    const char *space=r->space;
    if((space||method!=EVHTTP_REQ_GET)&&(!space||strcmp(space,account.space))){r->status=403;return;}
    if(!strcmp(op,"updates")){
        if(!account.root){r->status=403;return;}
        PROFILE_PHASE(updates,updates(r,method,type));
        return;
    }
    WorkspaceCache *cache=&worker->workspace;
    bool state=r->snapshot==STATE_SNAPSHOT;
    bool cached_read=r->snapshot!=NO_SNAPSHOT;
    bool persistent=cached_read||r->workspace_write;
    if(persistent){
        bool valid=cache->account==account.id&&!strcmp(cache->space,account.space)&&account.root==(cache->secondary==NULL);
        if(valid&&cache->secondary)PROFILE_PHASE(check_workspace,valid=check_workspace(cache->secondary));
        if(!valid)workspace_cache_clear(cache);
    }
    sqlite3 *db;
    PROFILE_PHASE(workspace,db=persistent?worker_workspace(master,&account,cache):workspace(master,&account,false));
    if(!db){r->status=503;return;}
    // session_account just read main on this connection, so the pager has
    // seen external commits as well. Never compare versions across reopened
    // workspaces. Tag misses *before* reading: a concurrent commit must
    // invalidate this reply on the next request, even if it races encoding.
    uint32_t version,local=0;
    bool eligible=cached_read&&sqlite3_file_control(master,"main",SQLITE_FCNTL_DATA_VERSION,&version)==SQLITE_OK;
    if(eligible&&db!=master){
        int status;
        PROFILE_DB_PHASE(workspace_version,db,status=workspace_version(db,&local));
        if(status!=200){workspace_cache_clear(cache);r->status=status;return;}
    }
    int plain=state?JSON_STATE:JSON_PDD,packed=state?ZSTD_STATE:ZSTD_PDD;
    if(eligible){
        if(db==master){
            if(cache->version!=version)discard_snapshots(cache);
            cache->version=version;
        }else{
            if(cache->workspace_version!=local)discard_snapshots(cache);
            cache->workspace_version=local;
            // Only the page includes data from main. Compare its entire
            // public account object after an external commit. A PDD read
            // must never advance the page's validation point.
            if(state&&(!cache->account_view||cache->version!=version)){
                json_t *info;
                PROFILE_DB_PHASE(check_account,master,info=page_account(master,&account));
                if(!info){r->status=500;return;}
                if(cache->account_view&&!json_equal(info,cache->account_view)){
                    PROFILE_PHASE(invalidate_account,discard_state(cache));
                }
                json_decref(cache->account_view);
                cache->account_view=info;
                cache->version=version;
            }
        }
        if(r->accept_zstd){
            SnapshotSlot *slot=&cache->slots[packed];
            if(slot->saved)PROFILE_PHASE(reuse_zstd,r->payload=retain(slot->saved));
            else if(slot->sending)r->payload=share_stream(&slot->sending,state);
            if(r->payload){r->status=200;return;}
        }
        SnapshotSlot *slot=&cache->slots[plain];
        if(state&&slot->saved)PROFILE_PHASE(reuse_state,r->payload=retain(slot->saved));
        if(!state&&slot->saved)PROFILE_PHASE(reuse_pdd,r->payload=retain(slot->saved));
        if(slot->sending)r->payload=share_stream(&slot->sending,state);
        // A compressed snapshot can fit even when the JSON did not. Restore
        // that same revision for other clients before querying SQLite again.
        if(!r->payload&&cache->slots[packed].saved){
            PROFILE_PHASE(decompress_zstd,r->payload=decompress_zstd(cache->slots[packed].saved));
            if(r->payload)cache_snapshot(cache,r->payload,plain);
        }
    }
#ifdef __GLIBC__
    // Reused and decompressed pages don't rebuild the large SQLite
    // aggregates. Only a fresh state read leaves those buffers behind.
    bool built_state=eligible&&state&&!r->payload;
#endif
    if(r->payload)r->status=200;
    else{
        private_api(r,master,db,&account,&worker->statement,eligible&&state?cache->account_view:NULL);
        if(eligible&&r->status==200&&r->payload){
            cache_snapshot(cache,r->payload,plain);
            // Local HTTP always sends plain JSON. Keep a compressed
            // fallback only for a newly built, oversized page. An active
            // transfer can still share the uncompressed buffer above.
            if(state&&!r->vary_encoding&&r->payload->length>snapshot_limit&&!cache->slots[packed].saved){
                Payload *copy;
                PROFILE_PHASE(compress_local_state,copy=compress_zstd(r->payload,1));
                if(copy){
                    cache_snapshot(cache,copy,packed);
                    release(copy);
                }
            }
        }
    }
    if(eligible&&r->accept_zstd&&r->status==200&&r->payload&&r->payload->length>=16384){
        Payload *encoded;
        PROFILE_PHASE(compress_zstd,encoded=compress_zstd(r->payload,1));
        if(encoded){
            cache_snapshot(cache,encoded,packed);
            release(r->payload);
            r->payload=encoded;
        }
    }
#ifdef __GLIBC__
    if(built_state&&r->status==200&&r->payload&&
       (r->payload->length>snapshot_limit||r->payload->original_length>snapshot_limit))
        PROFILE_PHASE(trim_rows,malloc_trim(0));
#endif
    if(db!=master&&!persistent)PROFILE_PHASE(close_workspace,sqlite3_close(db));
    // A failed transaction must never leak to the next request.
    if(r->workspace_write&&db!=master&&(r->status>=500||!sqlite3_get_autocommit(db)))workspace_cache_clear(cache);
}

void run_request(sqlite3 *master,Request *r,WorkerCache *cache){
#ifdef CARGO_SERVER_TIMING
    profile_request=r;
    double start=profile_milliseconds(),cpu_start=profile_thread_ms();
    r->count=1; // Reserve the first worker phase for the queue, filled at completion.
#endif
    // Settings combine the session grant, provider and policy from several
    // queries. Keep them on the same snapshot if another tab saves changes.
    bool settings=!strcmp(r->path,"/api/ai/settings");
    if(settings&&sqlite3_exec(master,"BEGIN",NULL,NULL,NULL)!=SQLITE_OK)r->status=503;
    else{
        route(master,r,cache);
        if(settings)sqlite3_exec(master,"ROLLBACK",NULL,NULL,NULL);
    }
    if(r->upload){
        evbuffer_free(r->upload);
        r->upload=NULL;
        r->body=NULL;
    }
#ifdef CARGO_SERVER_TIMING
    double cpu=profile_thread_ms();
    r->finished=profile_milliseconds();
    // Use one monotonic origin for all workers. The interval is metadata,
    // not another duration to add to the phases of the same request.
    char details[208];
    snprintf(details,sizeof details,"%s work=%.4f/%.4f",r->backlog,start-profile_origin,r->finished-profile_origin);
    if(cpu_start>=0&&cpu>=cpu_start){
        size_t used=strlen(details);
        snprintf(details+used,sizeof details-used,"/%.4f",cpu-cpu_start);
    }
    format_metric(r->metrics[0],sizeof r->metrics[0],"queue",start-r->submitted,__FILE__,__LINE__,__func__,details);
    profile_request=NULL;
#endif
}

void finish_request(Request *r){
    struct evhttp_request *http=r->http;
    if(!evhttp_request_get_connection(http)){
        evhttp_request_free(http);
        release(r->payload);
    }
    else{
        if(r->length)evbuffer_drain(evhttp_request_get_input_buffer(http),r->length);
        struct evkeyvalq *headers=evhttp_request_get_output_headers(http);
#ifdef CARGO_SERVER_TIMING
        for(size_t i=0;i<r->count;i++)evhttp_add_header(headers,"Server-Timing",r->metrics[i]);
        profile_socket=http;
        profile_phase("reply_queue",profile_span(r->finished,-1),__FILE__,__LINE__,__func__,
                      NULL,(ProfilePages){0},profile_json);
        profile_socket=NULL;
#endif
        if(r->session.set_cookie[0])evhttp_add_header(headers,"Set-Cookie",r->session.set_cookie);
        if(r->unchanged)evhttp_add_header(headers,"X-Cargo-Unchanged","1");
        if(r->vary_encoding&&r->status==200)evhttp_add_header(headers,"Vary","Accept-Encoding");
        if(r->payload||r->challenge)send_response(http,r->status,"application/json; charset=utf-8",r->challenge,r->payload);
        else fail(http,r->status?r->status:500);
    }
    sodium_memzero(r->session.set_cookie,sizeof r->session.set_cookie);
    free(r);
}

// If-None-Match uses weak comparison. A quoted entity tag can contain commas.
static bool page_matches(const char *condition,const char *tag){
    if(!condition)return false;
    condition+=strspn(condition," \t");
    if(*condition=='*')return !condition[1+strspn(condition+1," \t")];
    if(!strncmp(tag,"W/",2))tag+=2;
    size_t length=strlen(tag);
    while(*condition){
        condition+=strspn(condition," \t,");
        if(!strncmp(condition,"W/",2))condition+=2;
        if(*condition!='"')return false;
        const char *end=strchr(condition+1,'"');
        if(!end)return false;
        end++;
        bool match=(size_t)(end-condition)==length&&!memcmp(condition,tag,length);
        condition=end+strspn(end," \t");
        if(*condition&&*condition!=',')return false;
        if(match)return true;
    }
    return false;
}

static bool prepare_input(Request *job,struct evbuffer *buf){
    if(job->length<=16*1024){
        job->body=(const char *)evbuffer_pullup(buf,-1);
        return job->body!=NULL;
    }
    // Transfer the chains without copying the whole upload on the event
    // loop. No libevent connection or shared buffer goes to the worker.
    job->upload=evbuffer_new();
    return job->upload&&evbuffer_add_buffer(job->upload,buf)==0;
}

// Handle explicit, unweighted browser offers. Leave wildcards, quality
// preferences and other encodings to the HTTPS proxy.
static bool accepts_zstd(const char *header){
    if(!header||strchr(header,';'))return false;
    while(*header){
        header+=strspn(header," ,\t");
        size_t n=strcspn(header,",");
        size_t end=n;
        while(end&&(header[end-1]==' '||header[end-1]=='\t'))--end;
        if(end==4&&!evutil_ascii_strncasecmp(header,"zstd",4))return true;
        header+=n;
    }
    return false;
}

static void receive_request(struct evhttp_request *r,void *arg){
    App *app=arg;
    const char *path=evhttp_request_get_uri(r);
    struct evkeyvalq *headers=evhttp_request_get_input_headers(r);
    const char *host=evhttp_find_header(headers,"Host");
    const char *origin=evhttp_find_header(headers,"Origin");
    const char *client=evhttp_find_header(headers,"X-Cargo");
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
        send_response(r,200,"application/json","{\"service\":\"cargo-xxl\",\"protocol\":1,\"imports\":[\"dewu\"]}",NULL);
        return;
    }
    if(method==EVHTTP_REQ_GET && !strcmp(path,"/")){
        struct evkeyvalq *out=evhttp_request_get_output_headers(r);
        evhttp_add_header(out,"Cache-Control","private, no-cache");
        evhttp_add_header(out,"ETag",app->page_tag);
        if(app->packed_page)evhttp_add_header(out,"Vary","Accept-Encoding");
#ifdef CARGO_SERVER_TIMING
        profile_socket=r;
#endif
        bool fresh;
        PROFILE_PHASE(validate_page,fresh=page_matches(evhttp_find_header(headers,"If-None-Match"),app->page_tag));
        Payload *encoded=NULL;
        if(!fresh&&app->packed_page&&accepts_zstd(evhttp_find_header(headers,"Accept-Encoding")))
            PROFILE_PHASE(reuse_page_zstd,encoded=retain(app->packed_page));
#ifdef CARGO_SERVER_TIMING
        profile_socket=NULL;
#endif
        send_response(r,fresh?304:200,"text/html; charset=utf-8",app->page,encoded);
        return;
    }
    if(method==EVHTTP_REQ_GET && !strncmp(path,"/ocr/",5)){
        ocr_asset(r,app,path);return;
    }
    if(!client||strcmp(client,"8777")){fail(r,403);return;}
    if(strncmp(path,"/api/",5)){fail(r,404);return;}
    struct evbuffer *buf=evhttp_request_get_input_buffer(r);
    Request *job=calloc(1,sizeof *job);
    if(!job){fail(r,500);return;}
    job->http=r;job->path=path;job->method=method;
    job->length=evbuffer_get_length(buf);
    if(job->length){
#ifdef CARGO_SERVER_TIMING
        profile_socket=r;
#endif
        bool prepared;
        PROFILE_PHASE(prepare_input,prepared=prepare_input(job,buf));
#ifdef CARGO_SERVER_TIMING
        profile_socket=NULL;
#endif
        if(!prepared){
            if(job->upload)evbuffer_free(job->upload);
            free(job);fail(r,500);return;
        }
    }
    job->type=evhttp_find_header(headers,"Content-Type");
    job->session.cookie=evhttp_find_header(headers,"Cookie");
    job->revision=evhttp_find_header(headers,"X-Cargo-Version");
    job->format=evhttp_find_header(headers,"X-Cargo-State");
    job->space=evhttp_find_header(headers,"X-Cargo-Space");
    if(method==EVHTTP_REQ_GET){
        if(!strcmp(path,"/api/state")&&job->format&&!strcmp(job->format,"rows-v1"))job->snapshot=STATE_SNAPSHOT;
        if(!strcmp(path,"/api/pdd"))job->snapshot=PDD_SNAPSHOT;
    }
    job->vary_encoding=method==EVHTTP_REQ_GET&&!strncmp(app->origin,"https://",8)&&
                       (!strcmp(path,"/api/state")||!strcmp(path,"/api/pdd"));
    job->accept_zstd=job->vary_encoding&&accepts_zstd(evhttp_find_header(headers,"Accept-Encoding"));
#ifdef CARGO_SERVER_TIMING
    job->submitted=profile_milliseconds();
#endif
    if(!requests_push(app->pool,job)){
#ifdef CARGO_SERVER_TIMING
        profile_socket=r;
        emit_metric("queue_rejected",profile_milliseconds()-job->submitted,__FILE__,__LINE__,__func__,job->backlog);
        profile_socket=NULL;
#endif
        if(job->upload)evbuffer_free(job->upload);
        free(job);fail(r,503);
    }
}


#ifndef _WIN32
static void shutdown_signal(evutil_socket_t fd,short events,void *arg){
    (void)fd;(void)events;
    requests_stop(arg);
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
    StatementRows rows={0};
    if(status==200)status=encode_rows(preview,revision,&rows);
    json_decref(preview);
    sqlite3 *db=NULL;
    if(status==200){
        status=500;
        if(sqlite3_open_v2(file,&db,SQLITE_OPEN_READWRITE,NULL)==SQLITE_OK&&
           sqlite3_exec(db,"PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;",NULL,NULL,NULL)==SQLITE_OK){
            sqlite3_busy_timeout(db,1200);
            status=import_statement(db,&rows,revision,NULL,&result,NULL);
        }
    }
    sqlite3_close(db);
    if(status==200){json_dumpf(result,stdout,JSON_COMPACT);putchar('\n');}
    else fprintf(stderr,"Statement import failed (%d).\n",status);
    free(rows.data);json_decref(result);
    return status==200?0:1;
}
#endif
int main(int argc,char **argv){
#ifdef CARGO_SERVER_TIMING
    profile_origin=profile_milliseconds();
    double main_cpu=profile_thread_ms();
#endif
    // Install once before Jansson is used and before starting any threads.
    json_set_alloc_funcs(json_allocate,json_release);
    // SQLite's process-wide memory counters serialize allocations from
    // independent readers. Only build/profile-state uses those counters.
    sqlite3_config(SQLITE_CONFIG_MEMSTATUS,0);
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
    if(!sqlite3_threadsafe()){
        fprintf(stderr,"Cargo XXL needs SQLite with threading support for request workers.\n");
        return 1;
    }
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
#ifdef CARGO_SERVER_TIMING
    // Keep launch work separate from the first client's response.
    Request startup={.worker="startup"};
    profile_call_cpu=getenv("CARGO_PROFILE_CALL_CPU")!=NULL;
    if(getenv("CARGO_PROFILE_STARTUP"))profile_request=&startup;
#endif
    app.page_path=argv[2];
    PROFILE_PHASE(load_page,app.page=load_page(argv[2]));
    if(!app.page){fprintf(stderr,"Cannot open UI file.\n");return 1;}
    sqlite3 *master=NULL;
    int init;
    PROFILE_PHASE(open_master,init=sqlite3_open_v2(argv[1],&master,SQLITE_OPEN_READWRITE|SQLITE_OPEN_NOMUTEX,NULL));
    if(init!=SQLITE_OK){
        fprintf(stderr,"Cannot open database. Start the supplied launcher.\n");return 1;
    }
    sqlite3_busy_timeout(master,1200);
    const char *config="PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL;";
    PROFILE_DB_PHASE(configure_master,master,init=sqlite3_exec(master,config,NULL,NULL,NULL));
    if(init!=SQLITE_OK)return 1;
    PROFILE_PHASE(init_curl,init=curl_global_init(CURL_GLOBAL_DEFAULT)==CURLE_OK?200:500);
    if(init==200)PROFILE_DB_PHASE(accounts_init,master,init=accounts_init(master));
    if(init==200)PROFILE_DB_PHASE(ai_key_init,master,init=ai_key_init(master));
    if(init==200)PROFILE_DB_PHASE(init_store,master,init=init_store(master));
    if(init!=200){fprintf(stderr,"Cannot initialize Cargo XXL tables.\n");sqlite3_close(master);return 1;}
    // The bundled page is immutable until restart. A new process always
    // issues a fresh validator, including when a release was rolled back.
    unsigned char nonce[16];
    char hex[2*sizeof nonce+1];
    randombytes_buf(nonce,sizeof nonce);
    sodium_bin2hex(hex,sizeof hex,nonce,sizeof nonce);
    snprintf(app.page_tag,sizeof app.page_tag,"W/\"%s\"",hex);
    json_t *check=NULL;
    // Sample before reading so even a commit during the startup check
    // invalidates the page on the first reader's session lookup.
    FirstReader first={.db=master};
    bool versioned=sqlite3_file_control(master,"main",SQLITE_FCNTL_DATA_VERSION,&first.workspace.version)==SQLITE_OK;
    // Validate the same compact snapshot the UI will request. This keeps
    // the order and marketplace checks on a single pass through purchases.
    PROFILE_DB_PHASE(read_state,master,init=read_state(master,&check,true));
    if(init!=200){fprintf(stderr,"Cannot read shipment.\n");sqlite3_close(master);free(app.page);return 1;}
    if(versioned)PROFILE_DB_PHASE(prime_reader,master,prime_reader(&first,check));
    PROFILE_PHASE(json_decref,json_decref(check));
#ifdef __GLIBC__
    // Drop unused pages from the validation pass before starting threads.
    // The prepared page itself stays live in the first reader's cache.
    PROFILE_PHASE(trim_startup,malloc_trim(0));
#endif
    struct event_base *base;
    PROFILE_PHASE(event_base_new,base=event_base_new());
    if(!base)return 1;
    struct evhttp *server;
    PROFILE_PHASE(evhttp_new,server=evhttp_new(base));
    if(!server)return 1;
    evhttp_set_timeout(server,15);
    evhttp_set_max_headers_size(server,16384);
    evhttp_set_max_body_size(server,ORDER_IMPORT_BYTES);
    evhttp_set_allowed_methods(server,EVHTTP_REQ_GET|EVHTTP_REQ_PUT|EVHTTP_REQ_POST);
    evhttp_set_gencb(server,receive_request,&app);
    const char *bind_addr=getenv("CARGO_BIND");
    struct evhttp_bound_socket *bound;
    PROFILE_PHASE(bind_socket,bound=evhttp_bind_socket_with_handle(server,bind_addr?bind_addr:"127.0.0.1",(uint16_t)port));
    if(!bound){
        fprintf(stderr,"Could not listen on %s\n",app.host);return 1;
    }
    // Let accepted sockets send the tail of a multi-write response without
    // waiting for a delayed ACK, especially on reused local connections.
    int one=1;
    if(setsockopt(evhttp_bound_socket_get_fd(bound),IPPROTO_TCP,TCP_NODELAY,(const char *)&one,sizeof one))
        fprintf(stderr,"Could not enable TCP_NODELAY on %s\n",app.host);
    PROFILE_PHASE(requests_start,app.pool=requests_start(base,argv[1],&first));
    // Startup transfers both objects together or neither on early failure.
    if(first.db){workspace_cache_clear(&first.workspace);sqlite3_close(first.db);}
    if(!app.pool){fprintf(stderr,"Cannot start request workers.\n");return 1;}
#ifndef _WIN32
    struct event *term=evsignal_new(base,SIGTERM,shutdown_signal,app.pool);
    struct event *interrupt=evsignal_new(base,SIGINT,shutdown_signal,app.pool);
    if(!term||!interrupt||event_add(term,NULL)||event_add(interrupt,NULL))return 1;
#endif
    // HTTPS readers share one immutable representation. Pay for a denser
    // compression level only once, before entering the network loop.
    if(!strncmp(app.origin,"https://",8)){
        Payload raw={.body=app.page,.length=strlen(app.page)};
        if(raw.length>=16384)PROFILE_PHASE(compress_page,app.packed_page=compress_zstd(&raw,3));
    }
#ifdef CARGO_SERVER_TIMING
    if(profile_request){
        ProfileSpan launch=profile_span(profile_origin,main_cpu);
        profile_phase("main",launch,__FILE__,__LINE__,"process",NULL,(ProfilePages){0},(ProfileJson){0});
        profile_request=NULL;
        putchar('\n');
#ifdef __linux__
        // The parent can split its launch and readiness intervals when
        // both sides use the same system-wide monotonic clock.
        printf("Startup-Clock: %.4f %.4f\n",profile_origin,profile_origin+launch.ms);
#endif
    }
#endif
    printf("Cargo XXL   %s/\n",app.origin);fflush(stdout);
    int status=event_base_dispatch(base);
#ifndef _WIN32
    event_free(interrupt);event_free(term);
#endif
    requests_free(app.pool,server);
    event_base_free(base);
    release(app.packed_page);
    free(app.page);
    return status<0?1:0;
}
