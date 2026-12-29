#define _POSIX_C_SOURCE 200809L
#include "accounts.h"
#include "timing.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <sys/stat.h>
#include <unistd.h>

static const unsigned char schema[]={
#embed "accounts.sql" suffix(,)
0};
static const char base_schema[]={
#embed "../schema.sql" suffix(,)
0};
static sqlite3_stmt *query(sqlite3 *db,const char *sql){
    sqlite3_stmt *s=NULL;
    if(sqlite3_prepare_v2(db,sql,-1,&s,NULL)!=SQLITE_OK)return NULL;
    return s;
}
static const char *str(json_t *v,const char *key){
    return json_string_value(json_object_get(v,key));
}
static const char *col(sqlite3_stmt *s,int i){return (const char *)sqlite3_column_text(s,i);}
static void random_hex(char *to,size_t bytes){
    unsigned char r[32];
    randombytes_buf(r,bytes);sodium_bin2hex(to,bytes*2+1,r,bytes);
    sodium_memzero(r,sizeof r);
}
static int init_secondary(sqlite3 *db,sqlite3_stmt *s){
    Account a={0};
    snprintf(a.space,sizeof a.space,"%s",col(s,0));
    sqlite3 *w;
    PROFILE_PHASE(workspace,w=workspace(db,&a,false));
    if(!w)return 500;
    int status;
    PROFILE_DB_PHASE(init_store,w,status=init_store(w));
    PROFILE_PHASE(close_workspace,sqlite3_close(w));
    return status;
}
int accounts_init(sqlite3 *db){
    if(sodium_init()<0||sqlite3_exec(db,(const char *)schema,NULL,NULL,NULL)!=SQLITE_OK)return 500;
    if(sqlite3_table_column_metadata(db,"main","ai_settings","reasoning",NULL,NULL,NULL,NULL,NULL)!=SQLITE_OK&&
       sqlite3_exec(db,"ALTER TABLE ai_settings ADD COLUMN reasoning TEXT NOT NULL DEFAULT '' "
           "CHECK(reasoning IN('','off','low','medium','xhigh'))",NULL,NULL,NULL)!=SQLITE_OK)return 500;
    sqlite3_stmt *s=query(db,"SELECT space FROM accounts WHERE super=0");
    if(!s)return 500;
    int rc;
    while((rc=sqlite3_step(s))==SQLITE_ROW){
#ifdef CARGO_SERVER_TIMING
        profile_workspace++;
#endif
        int status;
        PROFILE_PHASE(init_secondary,status=init_secondary(db,s));
        if(status!=200)break;
    }
#ifdef CARGO_SERVER_TIMING
    profile_workspace=0;
#endif
    sqlite3_finalize(s);return rc==SQLITE_DONE?200:500;
}
bool setup_needed(sqlite3 *db){
    sqlite3_stmt *s=query(db,"SELECT 1 FROM accounts WHERE super=1");
    bool missing=s&&sqlite3_step(s)==SQLITE_DONE;
    sqlite3_finalize(s);return missing;
}
bool existing_only(void){
    const char *value=getenv("CARGO_EXISTING_ONLY");
    return value&&!strcmp(value,"1");
}
bool registration_open(sqlite3 *db){
    sqlite3_stmt *s=query(db,"SELECT enabled FROM registration_policy WHERE id=1");
    if(!s)return false;
    int rc=sqlite3_step(s);
    bool enabled=rc==SQLITE_DONE?!existing_only():rc==SQLITE_ROW&&sqlite3_column_int(s,0)==1;
    sqlite3_finalize(s);
    return enabled;
}
int set_registration(sqlite3 *db,const Account *a,json_t *in,json_t **out){
    if(!a->root)return 403;
    json_t *enabled=json_object_get(in,"enabled");
    if(json_object_size(in)!=1||!json_is_boolean(enabled))return 422;
    sqlite3_stmt *s=query(db,"INSERT INTO registration_policy(id,enabled) VALUES(1,?) "
                             "ON CONFLICT(id) DO UPDATE SET enabled=excluded.enabled");
    if(!s)return 500;
    sqlite3_bind_int(s,1,json_is_true(enabled));
    int rc=sqlite3_step(s);
    sqlite3_finalize(s);
    if(rc!=SQLITE_DONE)return 500;
    *out=json_pack("{s:O}","enabled",enabled);
    return 200;
}
// Only the authenticated account record can select the file. The first
// workspace keeps the original database, including all pre-upgrade orders.
sqlite3 *workspace(sqlite3 *db,const Account *a,bool create){
    if(a->root)return db;
    if(strlen(a->space)!=24||strspn(a->space,"0123456789abcdef")!=24)return NULL;
    char *file=sqlite3_mprintf("%s.%s.sqlite3",sqlite3_db_filename(db,"main"),a->space);
    if(!file)return NULL;
    sqlite3 *w=NULL;
    int flags=SQLITE_OPEN_READWRITE|SQLITE_OPEN_NOFOLLOW|(create?SQLITE_OPEN_CREATE:0);
    // A worker's secondary connection has the same owner as its primary.
    if(!sqlite3_db_mutex(db))flags|=SQLITE_OPEN_NOMUTEX;
    if(create&&access(file,F_OK)==0){sqlite3_free(file);return NULL;}
    int rc;
    PROFILE_PHASE(open_workspace,rc=sqlite3_open_v2(file,&w,flags,NULL));
    sqlite3_free(file);
    if(rc==SQLITE_OK){
        sqlite3_busy_timeout(w,1200);
        const char *sql="PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON";
        PROFILE_DB_PHASE(configure_workspace,w,rc=sqlite3_exec(w,sql,NULL,NULL,NULL));
    }
    if(rc==SQLITE_OK&&create)rc=sqlite3_exec(w,base_schema,NULL,NULL,NULL);
    if(rc==SQLITE_OK&&create)rc=sqlite3_exec(w,"INSERT INTO shipment(id,gross,tare,charge,sample) VALUES(1,1,0,0,'')",NULL,NULL,NULL);
    if(rc!=SQLITE_OK||(create&&init_store(w)!=200)){sqlite3_close(w);return NULL;}
    return w;
}
static bool cookie_hash(const char *c,unsigned char hash[32]){
    while(c&&*c){
        c+=strspn(c," ;\t");
        if(!strncmp(c,"cargo_session=",14)){
            c+=14;
            if(strcspn(c,";")!=64||strspn(c,"0123456789abcdef")!=64)return false;
            return !crypto_generichash(hash,32,(const unsigned char *)c,64,NULL,0);
        }
        c=strchr(c,';');
    }
    return false;
}
static uint64_t routing_tag(const unsigned char *key,const void *data,size_t bytes){
    uint64_t tag;
    static_assert(sizeof tag==crypto_shorthash_BYTES);
    crypto_shorthash((unsigned char *)&tag,data,bytes,key);
    return tag;
}
uint64_t account_tag(const unsigned char *key,sqlite3_int64 id){
    return routing_tag(key,&id,sizeof id);
}
uint64_t session_tag(const unsigned char *key,const char *cookie){
    unsigned char hash[32];
    if(!cookie_hash(cookie,hash))return 0;
    uint64_t tag=routing_tag(key,hash,sizeof hash);
    sodium_memzero(hash,sizeof hash);
    return tag;
}

// Bound the scan even when old sessions have expired. Keep the oldest
// hint first for FIFO eviction. Only the two keyed tags leave this file.
size_t restore_routes(sqlite3 *db,const unsigned char *key,ReaderRoute *routes,int limit){
    sqlite3_stmt *s=query(db,"SELECT account,digest FROM (SELECT rowid AS created,account,digest,expires "
        "FROM sessions ORDER BY rowid DESC LIMIT ?) WHERE expires>unixepoch() ORDER BY created");
    if(!s)return 0;
    size_t count=0;
    PROFILE_CURSOR(cursor,db,select_routes,tag_routes);
    if(sqlite3_bind_int(s,1,limit)==SQLITE_OK)while(PROFILE_NEXT(cursor,s)==SQLITE_ROW){
        const void *hash=sqlite3_column_blob(s,1);
        if(!hash||sqlite3_column_bytes(s,1)!=32)continue;
        routes[count++]=(ReaderRoute){routing_tag(key,hash,32),account_tag(key,sqlite3_column_int64(s,0))};
    }
    PROFILE_CURSOR_END(cursor,db);
    sqlite3_finalize(s);
    return count;
}

static void read_account(sqlite3_stmt *s,Account *a){
    a->id=sqlite3_column_int64(s,0);
    snprintf(a->login,sizeof a->login,"%s",col(s,1));
    snprintf(a->space,sizeof a->space,"%s",col(s,2));
    a->root=sqlite3_column_int(s,3)!=0;a->granted=sqlite3_column_int(s,4)!=0;
}

// Only decide whether to prepare the owner's page at startup. No digest
// is read here. Every request still goes through session_account.
bool active_owner(sqlite3 *db,Account *a){
    sqlite3_stmt *s=query(db,"SELECT id,login,space,super,allowed FROM accounts JOIN ai_access ON account_id=id "
        "WHERE super=1 AND EXISTS(SELECT 1 FROM sessions WHERE account=id AND expires>unixepoch())");
    bool active=s&&sqlite3_step(s)==SQLITE_ROW;
    if(active)read_account(s,a);
    return sqlite3_finalize(s)==SQLITE_OK&&active;
}

int session_account(sqlite3 *db,sqlite3_stmt **lookup,const Session *session,Account *a){
    unsigned char hash[32];
    if(!cookie_hash(session->cookie,hash))return 401;
    // Reuse only the SQL program on this worker's master connection.
    // Check expiry, permissions and workspace afresh on every request.
    static const char sql[]="SELECT id,login,space,super,allowed FROM accounts JOIN sessions ON id=account "
        "JOIN ai_access ON account_id=id WHERE digest=? AND expires>unixepoch()";
    if(!*lookup)PROFILE_DB_PHASE(prepare_session,db,*lookup=query(db,sql));
    sqlite3_stmt *s=*lookup;
    int rc=s?sqlite3_bind_blob(s,1,hash,32,SQLITE_STATIC):sqlite3_errcode(db);
    if(rc==SQLITE_OK)PROFILE_SQL_STEP(select_session,db,s,rc);
    if(rc==SQLITE_ROW)read_account(s,a);
    if(s){
        sqlite3_reset(s);
        sqlite3_clear_bindings(s);
    }
    sodium_memzero(hash,sizeof hash);
    if(rc==SQLITE_ROW)return 200;
    if(rc==SQLITE_DONE)return 401;
    sqlite3_finalize(s);
    *lookup=NULL;
    // Failure to read an existing session must not open the login screen.
    return rc==SQLITE_BUSY||rc==SQLITE_LOCKED?503:500;
}
json_t *account_info(const Account *a){
    return json_pack("{s:s,s:s,s:b,s:b}","login",a->login,"space",a->space,"super",a->root,"granted",a->granted);
}
static int end_session(sqlite3 *db,const Session *session){
    unsigned char hash[32];
    if(cookie_hash(session->cookie,hash)){
        sqlite3_stmt *s=query(db,"DELETE FROM sessions WHERE digest=?");
        if(!s)return 500;
        sqlite3_bind_blob(s,1,hash,32,SQLITE_STATIC);
        int rc=sqlite3_step(s);sqlite3_finalize(s);
        if(rc!=SQLITE_DONE)return 500;
    }
    return 200;
}
static int issue(sqlite3 *db,Session *session,sqlite3_int64 id){
    char token[65];unsigned char hash[32];
    random_hex(token,32);
    if(crypto_generichash(hash,32,(const unsigned char *)token,64,NULL,0))return 500;
    if(end_session(db,session)!=200)return 500;
    sqlite3_exec(db,"DELETE FROM sessions WHERE expires<=unixepoch()",NULL,NULL,NULL);
    sqlite3_stmt *s=query(db,"INSERT INTO sessions VALUES(?,?,unixepoch()+86400)");
    if(!s)return 500;
    sqlite3_bind_blob(s,1,hash,32,SQLITE_STATIC);sqlite3_bind_int64(s,2,id);
    int rc=sqlite3_step(s);sqlite3_finalize(s);
    if(rc!=SQLITE_DONE)return 500;
    session->issued_for=id;
    snprintf(session->set_cookie,sizeof session->set_cookie,"cargo_session=%s; Path=/api/; HttpOnly; SameSite=Strict; Max-Age=86400%s",token,
             getenv("CARGO_ORIGIN")&&!strncmp(getenv("CARGO_ORIGIN"),"https://",8)?"; Secure":"");
    sodium_memzero(token,sizeof token);return 200;
}
static int signup(sqlite3 *db,const char *login,const char *pass,bool root,sqlite3_int64 *id){
    size_t chars=0;
    for(const unsigned char *p=(const unsigned char *)pass;*p;p++)if((*p&0xc0)!=0x80)++chars;
    if(chars<12||strlen(pass)>256)return 422;
    if(root!=setup_needed(db))return 409;
    char hash[crypto_pwhash_STRBYTES];
    if(crypto_pwhash_str(hash,pass,strlen(pass),crypto_pwhash_OPSLIMIT_INTERACTIVE,crypto_pwhash_MEMLIMIT_INTERACTIVE))return 500;
    if(sqlite3_exec(db,"BEGIN IMMEDIATE",NULL,NULL,NULL)!=SQLITE_OK)return 503;
    int status=500;
    Account a={.root=root};random_hex(a.space,12);
    if(root!=setup_needed(db)){status=409;goto done;}
    if(!root&&!registration_open(db)){status=403;goto done;}
    sqlite3_stmt *s=query(db,"INSERT INTO accounts(login,password_hash,space,super) VALUES(?,?,?,?)");
    if(!s)goto done;
    sqlite3_bind_text(s,1,login,-1,SQLITE_STATIC);sqlite3_bind_text(s,2,hash,-1,SQLITE_STATIC);
    sqlite3_bind_text(s,3,a.space,-1,SQLITE_STATIC);sqlite3_bind_int(s,4,root);
    int rc=sqlite3_step(s);sqlite3_finalize(s);
    if(rc==SQLITE_CONSTRAINT){status=409;goto done;}
    if(rc!=SQLITE_DONE)goto done;
    *id=sqlite3_last_insert_rowid(db);
    if(!root){
        sqlite3 *w=workspace(db,&a,true);
        if(!w)goto done;
        sqlite3_close(w);
    }
    if(sqlite3_exec(db,"COMMIT",NULL,NULL,NULL)==SQLITE_OK)return 200;
done:
    sqlite3_exec(db,"ROLLBACK",NULL,NULL,NULL);return status;
}
int account_access(sqlite3 *db,Session *session,const char *op,json_t *in,json_t **out){
    if(!strcmp(op,"logout")){
        int status=end_session(db,session);
        strcpy(session->set_cookie,"cargo_session=; Path=/api/; HttpOnly; SameSite=Strict; Max-Age=0");
        *out=json_object();return status;
    }
    const char *login=str(in,"login"),*pass=str(in,"password");
    if(!login||strlen(login)<3||strlen(login)>64||strspn(login,"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-")!=strlen(login)
       ||!pass||!*pass||strlen(pass)>256)return 422;
    // A burst of public signups must not use up the login allowance.
    static time_t start;static unsigned logins,signups;
    bool login_attempt=!strcmp(op,"login");
    unsigned *attempts=login_attempt?&logins:&signups;
    time_t now=time(NULL);
    if(now-start>=60){logins=signups=0;start=now;}
    if(*attempts>=16)return 429;
    ++*attempts;
    sqlite3_int64 id=0;
    if(login_attempt){
        sqlite3_stmt *s=query(db,"SELECT id,password_hash FROM accounts WHERE login=?");
        if(!s)return 500;
        sqlite3_bind_text(s,1,login,-1,SQLITE_STATIC);
        if(sqlite3_step(s)==SQLITE_ROW&&!crypto_pwhash_str_verify(col(s,1),pass,strlen(pass)))id=sqlite3_column_int64(s,0);
        sqlite3_finalize(s);
        if(!id)return 401;
        --logins;
    }else{
        bool setup=!strcmp(op,"setup");
        if(!setup&&json_is_true(json_object_get(in,"super")))return 403;
        int status=signup(db,login,pass,setup,&id);
        if(status!=200)return status;
    }
    *out=json_object();
    return issue(db,session,id);
}

int personal_link(sqlite3 *db,const Account *a,json_t *in,json_t **out){
    const char *name=str(in,"name");
    if(!name||!*name)return 422;
    char token[65];random_hex(token,32);
    sqlite3_stmt *s=query(db,"UPDATE profiles SET token=CASE WHEN ? OR token IS NULL THEN ? ELSE token END WHERE name=? RETURNING token");
    if(!s)return 500;
    sqlite3_bind_int(s,1,json_is_true(json_object_get(in,"rotate")));
    sqlite3_bind_text(s,2,token,64,SQLITE_STATIC);sqlite3_bind_text(s,3,name,-1,SQLITE_STATIC);
    int rc=sqlite3_step(s);
    if(rc==SQLITE_ROW){
        char link[89];snprintf(link,sizeof link,"%s%s",a->space,col(s,0));
        *out=json_pack("{s:s}","token",link);
        rc=sqlite3_step(s);
    }
    sqlite3_finalize(s);
    return rc!=SQLITE_DONE?500:*out?200:404;
}
int personal_report(sqlite3 *master,json_t *in,json_t **out){
    const char *token=str(in,"token");
    if(!token||strlen(token)!=88||strspn(token,"0123456789abcdef")!=88)return 404;
    Account a={0};
    sqlite3_stmt *s=query(master,"SELECT super,space FROM accounts WHERE space=?");
    if(!s)return 500;
    sqlite3_bind_text(s,1,token,24,SQLITE_STATIC);
    if(sqlite3_step(s)==SQLITE_ROW){
        a.root=sqlite3_column_int(s,0)!=0;snprintf(a.space,sizeof a.space,"%s",col(s,1));
    }
    sqlite3_finalize(s);
    if(!*a.space)return 404;
    sqlite3 *db=workspace(master,&a,false);
    if(!db)return 500;
    int status=404;
    s=query(db,"SELECT name,display FROM profiles WHERE token=?");
    if(!s)status=500;
    else{
        sqlite3_bind_text(s,1,token+24,64,SQLITE_STATIC);
        // Only the stored link resolves the recipient, including for admins.
        if(sqlite3_step(s)==SQLITE_ROW)
            PROFILE_DB_PHASE(read_recipient_report,db,status=read_recipient_report(db,col(s,0),col(s,1),out));
        sqlite3_finalize(s);
    }
    if(db!=master)sqlite3_close(db);
    return status;
}
