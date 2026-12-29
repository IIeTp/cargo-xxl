#define _POSIX_C_SOURCE 200809L
#include "requests.h"
#include <event2/event.h>
#include <pthread.h>
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#ifdef __linux__
#include <sys/prctl.h>
#endif

// Keep two connections dedicated to reads. Each writer can take an
// independent workspace, with one large upload across the pair.
enum { WRITER, READER1, READER2, WRITER2, WORKERS };
enum { MAX_REQUESTS=32, MAX_BYTES=64*1024*1024 };
typedef struct {
    Request *first,*last;
} Queue;
typedef struct {
    Queue jobs;
#ifdef CARGO_SERVER_TIMING
    size_t waiting,running;
#endif
} WorkQueue;
typedef struct {
    Requests *pool;
    sqlite3 *db;
    WorkspaceCache initial;
    pthread_t thread;
    pthread_cond_t available;
    WorkQueue *queue;
    Request *active; // protected by the pool lock
    uint64_t reader_hint;
} Worker;

struct Requests {
    struct event_base *base;
    struct event *notify;
    evutil_socket_t sockets[2];
    pthread_mutex_t lock;
    bool shutdown;
    WorkQueue reads,writes;
    Queue completed;
    Worker workers[WORKERS];
    Worker *preferred[READ_SNAPSHOTS];
    unsigned char routing_key[crypto_shorthash_KEYBYTES];
    ReaderRoute routes[MAX_REQUESTS];
    size_t next_route;
    int started;
#ifdef CARGO_SERVER_TIMING
    unsigned last_id;
#endif
    // Admission and completion accounting is confined to the event loop.
    bool draining;
    size_t count,bytes;
};

static void push(Queue *q,Request *r){
    r->next=NULL;
    if(q->last)q->last->next=r;else q->first=r;
    q->last=r;
}

static Request *unlink_job(Queue *q,Request *prev){
    Request *r=prev?prev->next:q->first;
    if(r){
        if(prev)prev->next=r->next;else q->first=r->next;
        if(q->last==r)q->last=prev;
        r->next=NULL;
    }
    return r;
}

// Neither tag leaves this process. A collision, eviction or expired login
// can only affect the scheduling order. Every job still authenticates,
// selects its own database and checks the revision on the chosen worker.
static ReaderRoute *find_route(Requests *p,uint64_t client){
    if(!client)return NULL;
    for(size_t i=0;i<MAX_REQUESTS;i++)if(p->routes[i].client==client)return &p->routes[i];
    return NULL;
}

// Called with the pool lock after issuing a login or serving a snapshot.
static uint64_t remember_route(Requests *p,uint64_t client,sqlite3_int64 account){
    if(!client)return 0;
    ReaderRoute *route=find_route(p,client);
    if(!route)route=&p->routes[p->next_route++%MAX_REQUESTS];
    route->client=client;
    route->group=account_tag(p->routing_key,account);
    return route->group;
}

static bool same_snapshot(const Request *a,const Request *b){
    if(!a||!b->snapshot||a->snapshot!=b->snapshot)return false;
    if((a->space||b->space)&&(!a->space||!b->space||strcmp(a->space,b->space)))return false;
    if(a->reader_group&&a->reader_group==b->reader_group)return true;
    return a->session.cookie&&b->session.cookie&&!strcmp(a->session.cookie,b->session.cookie);
}

// Only these routes modify an individual workspace. Account, login, AI
// and unknown actions are barriers. A header can only affect scheduling:
// route() still authenticates and selects the file from the account.
static bool workspace_write(const Request *r){
    if(!r->space||strlen(r->space)!=24)return false;
    if(r->method==EVHTTP_REQ_PUT)return !strcmp(r->path,"/api/state");
    if(r->method!=EVHTTP_REQ_POST)return false;
    static const char *const paths[]={
        "/api/orders","/api/people","/api/remove","/api/refund","/api/loads","/api/arrivals",
        "/api/parcels","/api/manual","/api/link","/api/translation","/api/bank","/api/statement"
    };
    for(size_t i=0;i<sizeof paths/sizeof *paths;i++)if(!strcmp(r->path,paths[i]))return true;
    return false;
}

static bool pdf_request(const Request *r){
    return !strcmp(r->path,"/api/bank")||!strcmp(r->path,"/api/statement");
}

static bool bulk_write(const Request *r){
    return r->length>1024*1024||pdf_request(r);
}

#ifdef CARGO_SERVER_TIMING
static void wait_for(Request *r,const Request *active,const char *reason){
    if(r->waited_for)return;
    r->waited_for=active->request_id;
    r->wait_reason=reason;
}
#else
#define wait_for(r,active,reason) ((void)0)
#endif

static Request *take(Worker *w){
    Requests *p=w->pool;
    WorkQueue *queue=w->queue;
    Queue *q=&queue->jobs;
    Request *prev=NULL,*r=q->first;
    if(queue==&p->reads){
        while(r){
            int i=READER1;
            while(i<=READER2&&!same_snapshot(p->workers[i].active,r))++i;
            if(i>READER2)break;
            wait_for(r,p->workers[i].active,"snapshot");
            prev=r;
            r=r->next;
        }
    }else{
        bool second=w==&p->workers[WRITER2];
        Request *active=p->workers[second?WRITER:WRITER2].active;
        // Never pass a global action. Keep PDF extraction and its replay
        // cache on the primary, and only one large parse pool in use.
        while(r&&active){
            if(!r->workspace_write||!active->workspace_write){
                wait_for(r,active,"exclusive");
                return NULL;
            }
            if(!strcmp(r->space,active->space))wait_for(r,active,"workspace");
            else if(second&&pdf_request(r))wait_for(r,active,"primary");
            else if(bulk_write(r)&&bulk_write(active))wait_for(r,active,"bulk");
            else{
                // Small edits can pass a waiting upload. Respect the
                // earlier jobs of this workspace and FIFO among uploads.
                Request *older=q->first;
                bool bulk=bulk_write(r);
                while(older!=r&&strcmp(older->space,r->space)&&!(bulk&&bulk_write(older)))older=older->next;
                if(older==r)break;
                wait_for(r,older,strcmp(older->space,r->space)?"bulk":"workspace");
            }
            prev=r;
            r=r->next;
        }
    }
    if(!r)return NULL;
    w->active=unlink_job(q,prev);
#ifdef CARGO_SERVER_TIMING
    if(r->waited_for){
        size_t used=strlen(r->backlog);
        snprintf(r->backlog+used,sizeof r->backlog-used," reason=%s waited=%u",r->wait_reason,r->waited_for);
    }
    queue->waiting--;
    queue->running++;
#endif
    return r;
}

static void assign_writer(Worker *writer,Worker *current){
    if(writer->active||!take(writer))return;
    if(writer!=current)pthread_cond_signal(&writer->available);
}

// Both completion and admission can make a job runnable on the other
// connection. Claim it under the same lock, then wake just that worker.
static void assign_writes(Requests *pool,Worker *current){
    Worker *primary=&pool->workers[WRITER];
    assign_writer(primary,current);
    if(primary->active)assign_writer(&pool->workers[WRITER2],current);
}

void statement_cache_clear(StatementCache *cache){
    if(cache->rows.data){
        sodium_memzero(cache->rows.data,cache->rows.bytes);
        free(cache->rows.data);
    }
    sodium_memzero(cache,sizeof *cache);
}

static void *process(void *arg){
    Worker *worker=arg;
    Requests *p=worker->pool;
#if defined(CARGO_SERVER_TIMING) || defined(__linux__)
    static const char *const names[WORKERS]={"writer","reader1","reader2","writer2"};
    const char *name=names[worker-p->workers];
#ifdef __linux__
    // Keep scheduler activity attributable in a release build as well.
    prctl(PR_SET_NAME,name,0L,0L,0L);
#endif
#endif
    WorkerCache cache={.workspace=worker->initial};
    worker->initial=(WorkspaceCache){0};
    struct timespec expires={0};
    Request *r=NULL;
    for(;;){
        if(!r){
            pthread_mutex_lock(&p->lock);
            while(!worker->active&&!p->shutdown){
                if(!cache.statement.rows.data)pthread_cond_wait(&worker->available,&p->lock);
                else if(pthread_cond_timedwait(&worker->available,&p->lock,&expires))break;
            }
            r=worker->active;
            bool done=p->shutdown&&!r;
            pthread_mutex_unlock(&p->lock);
            if(done)break;
        }
        // Expire the writer's rows even when the server is idle. Free them
        // outside the queue lock, including on logout or a different job.
        if(cache.statement.rows.data&&(!r||strcmp(r->path,"/api/bank")||time(NULL)>=expires.tv_sec))
            statement_cache_clear(&cache.statement);
        if(!r)continue;
#ifdef CARGO_SERVER_TIMING
        r->worker=name;
#endif
        run_request(worker->db,r,&cache);
        if(cache.statement.rows.data){
            if(r->status!=200||cache.statement.rows.bytes>2*1024*1024)statement_cache_clear(&cache.statement);
            else expires.tv_sec=time(NULL)+60;
        }
        pthread_mutex_lock(&p->lock);
#ifdef CARGO_SERVER_TIMING
        worker->queue->running--;
#endif
        if(r->session.set_cookie[0]&&r->status==200){
            // Forget a replaced or logged-out client.
            if(r->session.cookie){
                ReaderRoute *old=find_route(p,session_tag(p->routing_key,r->session.cookie));
                if(old)*old=(ReaderRoute){0};
            }
            if(strcmp(r->path,"/api/logout"))
                remember_route(p,session_tag(p->routing_key,r->session.set_cookie),r->session.issued_for);
        }
        if(r->snapshot&&r->status==200){
            p->preferred[r->snapshot]=worker;
            if(!r->reader_group&&r->reader_hint)
                r->reader_group=remember_route(p,r->reader_hint,cache.workspace.account);
            worker->reader_hint=r->reader_group;
        }
        worker->active=NULL;
        push(&p->completed,r);
        // Claim the next eligible job before waking the network loop.
        // This keeps queued duplicates on the same connection at handoff.
        if(worker->queue==&p->writes){
            assign_writes(p,worker);
            r=worker->active;
        }else r=take(worker);
        pthread_mutex_unlock(&p->lock);
        // At most MAX_REQUESTS one-byte notifications can be outstanding.
        // Workers never modify libevent connections or call into its loop.
        int rc;
        do{rc=(int)send(p->sockets[1],"!",1,0);}while(rc<0&&EVUTIL_SOCKET_ERROR()==EINTR);
        if(rc!=1)break;
    }
    workspace_cache_clear(&cache.workspace);
    statement_cache_clear(&cache.statement);
    sqlite3_finalize(cache.session_lookup);
    return NULL;
}

// Count the request until the response is sent or the client goes away.
// Otherwise the last queued reply can be discarded during shutdown.
static void released(struct evhttp_connection *conn,void *arg){
    (void)conn;
    Requests *p=arg;
    if(!--p->count&&p->draining)event_base_loopexit(p->base,NULL);
}

static void sent(struct evhttp_request *http,void *arg){
    struct evhttp_connection *conn=evhttp_request_get_connection(http);
    evhttp_connection_set_closecb(conn,NULL,NULL);
    released(conn,arg);
}

static void complete(evutil_socket_t fd,short events,void *arg){
    (void)events;
    Requests *p=arg;
    char notifications[MAX_REQUESTS];
    int n=(int)recv(fd,notifications,sizeof notifications,0);
    for(int i=0;i<n;++i){
        pthread_mutex_lock(&p->lock);
        Request *r=unlink_job(&p->completed,NULL);
        pthread_mutex_unlock(&p->lock);
        p->bytes-=r->length;
        struct evhttp_connection *conn=evhttp_request_get_connection(r->http);
        if(conn){
            evhttp_connection_set_closecb(conn,released,p);
            evhttp_request_set_on_complete_cb(r->http,sent,p);
        }else released(NULL,p);
        finish_request(r);
    }
}

// When a single client is active, keep separate state and sync caches.
// When two clients alternate, avoid evicting each other's snapshots.
// Routing never authorizes a request or identifies a database to open.
static Worker *idle_reader(Requests *p,const Request *r){
    Worker *first=p->preferred[r->snapshot];
    if(!first){
        // Settings and reports have no reusable snapshot. Leave the last
        // state reader available for the more expensive page request.
        Worker *state=p->preferred[STATE_SNAPSHOT];
        first=&p->workers[state==&p->workers[READER1]&&state->reader_hint?READER2:READER1];
    }
    Worker *other=&p->workers[first==&p->workers[READER1]?READER2:READER1];
    if(first->active)return other->active?NULL:other;
    uint64_t hint=r->reader_group?r->reader_group:r->reader_hint;
    if(!other->active&&hint&&first->reader_hint&&first->reader_hint!=hint&&
       (!other->reader_hint||other->reader_hint==hint))return other;
    return first;
}

bool requests_push(Requests *p,Request *r){
    // These POSTs only read SQLite. Polling consumes a completed in-memory
    // job under the job mutex. Submitting work still uses the writer.
    bool read=r->method==EVHTTP_REQ_GET||!strcmp(r->path,"/api/report")||
              !strcmp(r->path,"/api/ai/settings")||!strcmp(r->path,"/api/ai/result");
    WorkQueue *queue=read?&p->reads:&p->writes;
    r->workspace_write=!read&&workspace_write(r);
    const char *limit=p->draining?"draining":p->count>=MAX_REQUESTS?"requests":
                      r->length>MAX_BYTES-p->bytes?"bytes":NULL;
    // The initial page request has no workspace header. Use a process-local
    // hint without retaining cookies or exposing them in the profile.
    if(!limit&&r->snapshot&&r->session.cookie)
        r->reader_hint=session_tag(p->routing_key,r->session.cookie);
    // libevent retains incoming requests until we reply. Keep its default
    // ownership so it also reclaims replies abandoned mid-transfer.
    pthread_mutex_lock(&p->lock);
#ifdef CARGO_SERVER_TIMING
    // Sample ahead of admission. Only the first two counts are specific
    // to the chosen queue. The two capacity limits apply across queues.
    // Correlate requests across connections without retaining URLs, cookies
    // or account data. Zero means that the worker was idle at admission.
    if(!++p->last_id)++p->last_id;
    r->request_id=p->last_id;
    unsigned active[WORKERS]={0};
    for(int i=0;i<WORKERS;i++)if(p->workers[i].active)active[i]=p->workers[i].active->request_id;
    snprintf(r->backlog,sizeof r->backlog," backlog=%s/%zu/%zu/%zu/%zu/%zu jobs=%u/%u/%u/%u/%u%s%s",
             read?"read":"write",queue->waiting,queue->running,p->count,p->bytes,r->length,
             r->request_id,active[WRITER],active[READER1],active[READER2],active[WRITER2],
             limit?" reason=":"",limit?limit:"");
    if(!limit)queue->waiting++;
#endif
    if(limit){pthread_mutex_unlock(&p->lock);return false;}
    if(r->reader_hint){
        ReaderRoute *route=find_route(p,r->reader_hint);
        if(route)r->reader_group=route->group;
    }
    p->count++;p->bytes+=r->length;
    push(&queue->jobs,r);
    if(read){
        Worker *w=idle_reader(p,r);
        if(w&&take(w))pthread_cond_signal(&w->available);
    }else assign_writes(p,NULL);
    pthread_mutex_unlock(&p->lock);
    return true;
}

void requests_stop(Requests *p){
    p->draining=true;
    if(!p->count)event_base_loopexit(p->base,NULL);
}

void requests_free(Requests *p,struct evhttp *server){
    pthread_mutex_lock(&p->lock);
    p->shutdown=true;
    for(int i=0;i<p->started;i++)pthread_cond_signal(&p->workers[i].available);
    pthread_mutex_unlock(&p->lock);
    for(int i=0;i<p->started;i++)pthread_join(p->workers[i].thread,NULL);
    for(int i=0;i<WORKERS;i++){
        // If pthread_create failed, the first reader never took its page.
        workspace_cache_clear(&p->workers[i].initial);
        sqlite3_close(p->workers[i].db);
    }
    Request *r;
    while((r=unlink_job(&p->completed,NULL)))finish_request(r);
    if(server)evhttp_free(server);
    if(p->notify)event_free(p->notify);
    evutil_closesocket(p->sockets[0]);evutil_closesocket(p->sockets[1]);
    for(int i=0;i<WORKERS;i++)pthread_cond_destroy(&p->workers[i].available);
    pthread_mutex_destroy(&p->lock);
    sodium_memzero(p->routing_key,sizeof p->routing_key);
    free(p);
}

Requests *requests_start(struct event_base *base,const char *file,FirstReader *first){
    Requests *p=calloc(1,sizeof *p);
    if(!p)return NULL;
    p->base=base;
#ifdef _WIN32
    int family=AF_INET;
#else
    int family=AF_UNIX;
#endif
    if(evutil_socketpair(family,SOCK_STREAM,0,p->sockets)){free(p);return NULL;}
    if(pthread_mutex_init(&p->lock,NULL))goto close_sockets;
    for(int i=0;i<WORKERS;i++)if(pthread_cond_init(&p->workers[i].available,NULL)){
        for(int j=0;j<i;j++)pthread_cond_destroy(&p->workers[j].available);
        goto destroy_lock;
    }
    p->preferred[STATE_SNAPSHOT]=&p->workers[READER1];
    p->preferred[PDD_SNAPSHOT]=&p->workers[READER2];
    crypto_shorthash_keygen(p->routing_key);
    PROFILE_DB_PHASE(restore_routes,first->db,p->next_route=restore_routes(first->db,p->routing_key,p->routes,MAX_REQUESTS));
    if(first->workspace.slots[JSON_STATE].saved||first->workspace.slots[ZSTD_STATE].saved)
        p->workers[READER1].reader_hint=account_tag(p->routing_key,first->workspace.account);
    p->notify=event_new(base,p->sockets[0],EV_READ|EV_PERSIST,complete,p);
    if(!p->notify||event_add(p->notify,NULL))goto failed;
    for(int i=0;i<WORKERS;i++){
        Worker *w=&p->workers[i];
        w->pool=p;w->queue=(i==WRITER||i==WRITER2)?&p->writes:&p->reads;
        // Only this worker uses the connection and its statements from
        // pthread_create until pthread_join. SQLite still locks the file.
        if(i==READER1){
            w->db=first->db;
            w->initial=first->workspace;
            *first=(FirstReader){0};
        }else if(sqlite3_open_v2(file,&w->db,SQLITE_OPEN_READWRITE|SQLITE_OPEN_NOMUTEX,NULL)!=SQLITE_OK)goto failed;
        sqlite3_busy_timeout(w->db,1200);
        if(sqlite3_exec(w->db,"PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;",
                        NULL,NULL,NULL)!=SQLITE_OK||pthread_create(&w->thread,NULL,process,w))goto failed;
        p->started++;
    }
    return p;
failed:
    requests_free(p,NULL);
    return NULL;
destroy_lock:
    pthread_mutex_destroy(&p->lock);
close_sockets:
    evutil_closesocket(p->sockets[0]);evutil_closesocket(p->sockets[1]);
    free(p);
    return NULL;
}
