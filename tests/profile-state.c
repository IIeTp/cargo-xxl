// Exercise the real store entry points. Only --page-reads needs a disk pager.
#include "accounts.h"
#include "import.h"
#include "profile-pages.h"
#include "profile-sql.h"
#include <sodium.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#undef sqlite3_step
#undef sqlite3_finalize
#undef sqlite3_bind_text
#undef sqlite3_prepare_v2
#undef sqlite3_exec
#undef json_pack
#undef cargo_allocate
#undef malloc
#undef realloc
#undef calloc

#ifdef CARGO_CALLGRIND
#include <valgrind/callgrind.h>
static const char *selected_phase;
static bool first_sample;
static ProfileOwner *instrumented;
#endif

static double now(void){
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC,&t);
    return (double)t.tv_sec*1000+(double)t.tv_nsec/1000000;
}

// This binary has one thread. Use the same allocator as Jansson's default
// and count requested bytes separately from the wall-clock samples.
typedef struct {json_int_t calls,bytes;} Allocations;
static Allocations *collect;
static ProfileOwner *owner;
static json_t *sites;
// Only the warm-up collects allocations. Callgrind, when requested,
// instruments one matching invocation in the first regular sample.
static void begin_sample(int i,Allocations *counts){
    if(i<0)collect=counts;
#ifdef CARGO_CALLGRIND
    first_sample=i==0;
#endif
}
static void end_sample(void){
    collect=NULL;
#ifdef CARGO_CALLGRIND
    first_sample=false;
#endif
}
void profile_begin(ProfileOwner *current,const char *name){
    current->parent=owner;
    owner=current;
    if(collect)current->sqlite_before=sqlite3_memory_used();
#ifdef CARGO_CALLGRIND
    if(first_sample&&selected_phase&&!strcmp(name,selected_phase)){
        instrumented=current;
        selected_phase=NULL;
        CALLGRIND_START_INSTRUMENTATION;
    }
#else
    (void)name;
#endif
}
void profile_end(ProfileOwner *current,const char *name,const char *file,const char *caller,int line){
#ifdef CARGO_CALLGRIND
    if(current==instrumented){
        CALLGRIND_STOP_INSTRUMENTATION;
        instrumented=NULL;
        fprintf(stderr,"Callgrind %s %s %d %s %s\n",name,file,line,caller,sqlite3_libversion());
    }
#endif
    owner=current->parent;
    if(!collect)return;
    // One connection, one thread. Attribute net changes (including
    // releases) to the innermost phase without disturbing the peak.
    sqlite3_int64 delta=sqlite3_memory_used()-current->sqlite_before;
    if(owner)owner->sqlite_children+=delta;
    // Exclude the diagnostic records themselves from both counters.
    Allocations *saved=collect;
    collect=NULL;
    if(!sites)sites=json_array();
    json_array_append_new(sites,json_pack("{s:s,s:s,s:s,s:i,s:I,s:I,s:I}","name",name,"file",file,
        "caller",caller,"line",line,"calls",current->calls,"bytes",current->bytes,
        "sqliteDeltaBytes",(json_int_t)(delta-current->sqlite_children)));
    collect=saved;
}
#ifdef CARGO_CALLGRIND
// Instrument the entire cursor once. Toggle collection around each
// SQLite call, preserving the simulated caches across rows.
void cursor_begin(InstructionCursor *c,const char *selection,const char *packing){
    if(!first_sample||!selected_phase)return;
    c->selecting=!strcmp(selected_phase,selection);
    if(!c->selecting&&strcmp(selected_phase,packing))return;
    c->phase=selected_phase;
    profile_begin(&c->owner,c->phase);
    if(c->selecting)CALLGRIND_TOGGLE_COLLECT;
}
int cursor_step(sqlite3_stmt *st){
    CALLGRIND_TOGGLE_COLLECT;
    int rc=sqlite3_step(st);
    CALLGRIND_TOGGLE_COLLECT;
    return rc;
}
void cursor_end(InstructionCursor *c,const char *file,const char *caller){
    if(!c->phase)return;
    if(c->selecting)CALLGRIND_TOGGLE_COLLECT;
    profile_end(&c->owner,c->phase,file,caller,c->line);
}
#endif

static void *count_malloc(size_t size){
    if(collect){
        collect->calls++;
        collect->bytes+=(json_int_t)size;
        if(owner){owner->calls++;owner->bytes+=(json_int_t)size;}
    }
    return malloc(size);
}
static json_t *allocation_totals(Allocations counts){
    return json_pack("{s:I,s:I}","calls",counts.calls,"bytes",counts.bytes);
}

static json_t *trace;
// This benchmark is single-threaded and has exactly one SQLite connection.
// The high-water mark is process-wide. Collect action and step peaks in
// different passes so resetting a counter cannot erase the action peak.
static sqlite3_int64 memory_start(void){
    sqlite3_memory_highwater(1);
    return sqlite3_memory_used();
}

static json_t *memory_end(sqlite3_int64 before){
    return json_pack("{s:I,s:I,s:I}","beforeBytes",(json_int_t)before,
        "peakBytes",(json_int_t)sqlite3_memory_highwater(0),"afterBytes",(json_int_t)sqlite3_memory_used());
}

static json_t *record(const char *phase,const char *file,const char *caller,int line,
                      const char *statement,double elapsed){
    json_t *rows=json_object_get(trace,phase);
    const char *description=!strcmp(phase,"jsonPack")?"format":
                            !strcmp(phase,"allocation")||!strcmp(phase,"buffers")?"function":"statement";
    size_t i;
    json_t *row;
    json_array_foreach(rows,i,row){
        if(json_integer_value(json_object_get(row,"line"))==line&&
           !strcmp(json_string_value(json_object_get(row,"file")),file)&&
           !strcmp(json_string_value(json_object_get(row,description)),statement))break;
    }
    if(i==json_array_size(rows)){
        row=json_pack("{s:s,s:s,s:i,s:s,s:i,s:f}","file",file,"caller",caller,
            "line",line,description,statement,"calls",0,"ms",0.0);
        json_array_append_new(rows,row);
    }
    json_t *calls=json_object_get(row,"calls"),*ms=json_object_get(row,"ms");
    json_integer_set(calls,json_integer_value(calls)+1);
    json_real_set(ms,json_real_value(ms)+elapsed);
    return row;
}

// Only application allocations are intercepted here. Jansson has a
// separate allocator and SQLite tracks its own memory high-water mark.
static size_t remaining;
static bool drop_allocation(void){
    return remaining&&!--remaining;
}
void *profile_buffer(void *ptr,size_t count,size_t size,const char *op,const char *file,const char *caller,int line){
    if(drop_allocation())return NULL;
    bool zeroed=!strcmp(op,"calloc");
    double start=trace?now():0;
    void *result=zeroed?calloc(count,size):realloc(ptr,size);
    if(!trace)return result;
    json_t *row=record("buffers",file,caller,line,op,now()-start);
    json_object_set_new(row,"bytes",json_integer(json_integer_value(json_object_get(row,"bytes"))+(json_int_t)(count*size)));
    return result;
}

bool profile_allocate(int32_t charge,const int32_t *weights,int32_t count,int32_t *parts,
                      const char *file,const char *caller,int line){
    if(!trace)return cargo_allocate(charge,weights,count,parts);
    double start=now();
    bool ok=cargo_allocate(charge,weights,count,parts);
    json_t *row=record("allocation",file,caller,line,"cargo_allocate",now()-start);
    if(ok){
        int64_t total=0,extra=charge;
        for(int32_t i=0;i<count;i++)total+=weights[i];
        for(int32_t i=0;i<count;i++)extra-=(int64_t)charge*weights[i]/total;
        json_object_set_new(row,"weights",json_integer(json_integer_value(json_object_get(row,"weights"))+count));
        json_object_set_new(row,"extraUnits",json_integer(json_integer_value(json_object_get(row,"extraUnits"))+extra));
    }
    return ok;
}

json_t *profile_pack(const char *file,const char *caller,int line,const char *format,...){
    va_list ap;
    va_start(ap,format);
    Allocations counts={0};
    if(trace)collect=&counts;
    double start=trace?now():0;
    json_t *value=json_vpack_ex(NULL,0,format,ap);
    if(trace){
        collect=NULL;
        json_t *row=record("jsonPack",file,caller,line,format,now()-start);
        json_t *prior=json_object_get(row,"allocations");
        counts.calls+=json_integer_value(json_object_get(prior,"calls"));
        counts.bytes+=json_integer_value(json_object_get(prior,"bytes"));
        json_object_set_new(row,"allocations",allocation_totals(counts));
    }
    va_end(ap);
    return value;
}

// Match the exact compiled SQL, including comments. A copied benchmark
// binary must keep pointing to its own sources if the checkout changes.
typedef struct {const char *file,*sql;} SqlFile;
static const SqlFile files[]={
#include "../build/profile-sql.inc"
};
static json_t *sql_location(const char *sql){
    // delivery_rows prefixes the embedded query with a one-line filter.
    static const char prefix[]="WITH load_items AS (";
    if(!strncmp(sql,prefix,sizeof prefix-1)){
        const char *end=strchr(sql,'\n');
        if(end)sql=end+1;
    }
    size_t n=strlen(sql);
    for(size_t i=0;i<sizeof files/sizeof *files;i++){
        const char *body=files[i].sql;
        if(!strncmp(body,sql,n)&&!body[n+strspn(body+n," \r\n\t")])
            return json_pack("{s:s,s:i}","file",files[i].file,"line",source_line(body,sql_start(body)));
    }
    return NULL;
}
static void attach_source(json_t *row,const char *sql){
    if(json_integer_value(json_object_get(row,"calls"))!=1)return;
    json_t *source=sql_location(sql);
    if(source)json_object_set_new(row,"source",source);
}

// Record lengths, never parameter values. SQLITE_TRANSIENT requests a copy
// even when a batch already owns its strings until statement finalization.
int profile_bind_text(sqlite3_stmt *st,int index,const char *value,int size,sqlite3_destructor_type release,
                      const char *file,const char *caller,int line){
    if(!trace)return sqlite3_bind_text(st,index,value,size,release);
    json_int_t bytes=!value?0:size<0?(json_int_t)strlen(value):size;
    double start=now();
    int rc=sqlite3_bind_text(st,index,value,size,release);
    double elapsed=now()-start;
    json_t *row=record("bindText",file,caller,line,sqlite3_sql(st),elapsed);
    attach_source(row,sqlite3_sql(st));
    json_int_t total=json_integer_value(json_object_get(row,"bytes"));
    json_int_t copied=json_integer_value(json_object_get(row,"copyBytes"));
    json_object_set_new(row,"bytes",json_integer(total+bytes));
    json_object_set_new(row,"copyBytes",json_integer(copied+(release==SQLITE_TRANSIENT?bytes:0)));
    return rc;
}

int profile_prepare(sqlite3 *db,const char *sql,int bytes,sqlite3_stmt **st,const char **tail,
                    const char *file,const char *caller,int line){
    if(!trace)return sqlite3_prepare_v2(db,sql,bytes,st,tail);
    double start=now();
    int rc=sqlite3_prepare_v2(db,sql,bytes,st,tail);
    double elapsed=now()-start;
    if(rc==SQLITE_OK&&*st){
        json_t *row=record("prepare",file,caller,line,sqlite3_sql(*st),elapsed);
        attach_source(row,sqlite3_sql(*st));
    }
    return rc;
}

static void add_counter(json_t *counters,const char *name,unsigned delta){
    json_t *value=json_object_get(counters,name);
    json_integer_set(value,json_integer_value(value)+delta);
}

// In the trace pass only. Take the first/last occupancy and accumulate
// only work inside this statement, excluding other interleaved cursors.
static void record_pages(json_t *row,ProfilePages before,ProfilePages after){
    json_t *pages=json_object_get(row,"pages");
    if(!pages){
        pages=json_pack("{s:i,s:i,s:i,s:i}","hits",0,"misses",0,"writes",0,"spills",0);
        json_object_set_new(row,"pages",pages);
        json_object_set_new(row,"pageCache",json_pack("{s:I,s:i}","beforeBytes",(json_int_t)before.cache_bytes,
                                                      "afterBytes",0));
    }
    ProfilePages delta=profile_page_delta(after,before);
    add_counter(pages,"hits",delta.hits);
    add_counter(pages,"misses",delta.misses);
    add_counter(pages,"writes",delta.writes);
    add_counter(pages,"spills",delta.spills);
    json_integer_set(json_object_get(json_object_get(row,"pageCache"),"afterBytes"),delta.cache_bytes);
}

// A prepared statement may be stepped many times. Consume each delta
// once. sqlite3_exec closes each statement after its single callback.
static void record_statement(json_t *row,sqlite3_stmt *st,int reset){
    static const struct {const char *name;int code;} metrics[]={
        {"vmSteps",SQLITE_STMTSTATUS_VM_STEP},{"fullScanSteps",SQLITE_STMTSTATUS_FULLSCAN_STEP},
        {"reprepares",SQLITE_STMTSTATUS_REPREPARE},{"sorts",SQLITE_STMTSTATUS_SORT},
        {"autoIndexRows",SQLITE_STMTSTATUS_AUTOINDEX}
    };
    for(size_t i=0;i<sizeof metrics/sizeof *metrics;i++){
        int delta=sqlite3_stmt_status(st,metrics[i].code,reset);
        json_t *value=json_object_get(row,metrics[i].name);
        if(value)json_integer_set(value,json_integer_value(value)+delta);
        else json_object_set_new(row,metrics[i].name,json_integer(delta));
    }
}

typedef struct {
    const char *source,*cursor;
    sqlite3_stmt *active;
    sqlite3_int64 before,memory;
    ProfilePages pages;
    json_t *rows;
    double start,overhead;
} Program;

#ifdef CARGO_PROFILE_VM
// COMPLEX includes the operators around a scan (such as MATERIALIZE
// or USE TEMP B-TREE). A missing SQLite counter is -1, not a skipped
// operator. Keep scans separately for clients that consume only loops.
static void scan_plan(sqlite3_stmt *st,json_t *row){
    json_t *loops=json_array(),*nodes=json_array();
    const int flags=SQLITE_SCANSTAT_COMPLEX;
    for(int i=0;;i++){
        const char *name=NULL,*plan=NULL;
        if(sqlite3_stmt_scanstatus_v2(st,i,SQLITE_SCANSTAT_NAME,flags,&name)||
           sqlite3_stmt_scanstatus_v2(st,i,SQLITE_SCANSTAT_EXPLAIN,flags,&plan))break;
        json_t *node=json_pack("{s:s?,s:s?}","name",name,"plan",plan);
        static const struct {const char *name;int code;} metrics[]={
            {"runs",SQLITE_SCANSTAT_NLOOP},{"visits",SQLITE_SCANSTAT_NVISIT},{"cycles",SQLITE_SCANSTAT_NCYCLE}
        };
        for(size_t j=0;j<sizeof metrics/sizeof *metrics;j++){
            sqlite3_int64 value;
            if(!sqlite3_stmt_scanstatus_v2(st,i,metrics[j].code,flags,&value)&&value>=0)
                json_object_set_new(node,metrics[j].name,json_integer(value));
        }
        int id;
        if(!sqlite3_stmt_scanstatus_v2(st,i,SQLITE_SCANSTAT_SELECTID,flags,&id)&&id>=0)
            json_object_set_new(node,"selectId",json_integer(id));
        if(!sqlite3_stmt_scanstatus_v2(st,i,SQLITE_SCANSTAT_PARENTID,flags,&id)&&id>=0)
            json_object_set_new(node,"parentId",json_integer(id));
        double estimate;
        if(name&&!sqlite3_stmt_scanstatus_v2(st,i,SQLITE_SCANSTAT_EST,flags,&estimate)&&estimate>0)
            json_object_set_new(node,"estimate",json_real(estimate));
        json_array_append_new(name?loops:nodes,node);
    }
    json_object_set_new(row,"loops",loops);
    json_object_set_new(row,"planNodes",nodes);
}
#endif

// Scope the trace to a single sqlite3_exec on this private connection.
// Trigger callbacks share the active statement and must not restart it.
static int program_event(unsigned event,void *context,void *statement,void *unused){
    (void)unused;
    Program *p=context;
    if(event==SQLITE_TRACE_STMT&&!p->active){
        double started=now();
        p->active=statement;
        p->before=sqlite3_total_changes64(sqlite3_db_handle(p->active));
        p->pages=profile_pages(sqlite3_db_handle(p->active));
        p->memory=memory_start();
        p->start=now();
        p->overhead+=p->start-started;
    }else if(event==SQLITE_TRACE_PROFILE&&p->active==statement){
        double end=now();
        const char *sql=sqlite3_sql(p->active);
        const char *position=strstr(p->cursor,sql);
        if(position){
            const char *begin=sql_start(position);
            sqlite3_int64 changes=sqlite3_total_changes64(sqlite3_db_handle(p->active))-p->before;
            json_t *row=json_pack("{s:i,s:s#,s:f,s:I,s:I}","line",source_line(p->source,begin),
                "sql",begin,(int)strcspn(begin,"\r\n"),"ms",end-p->start,
                "stepPeakExtraBytes",(json_int_t)(sqlite3_memory_highwater(0)-p->memory),
                "changes",(json_int_t)changes);
            record_statement(row,p->active,0);
            record_pages(row,p->pages,profile_pages(sqlite3_db_handle(p->active)));
#ifdef CARGO_PROFILE_VM
            // sqlite3_exec owns the handle. Only inspect its counters
            // here, without executing additional SQL inside the callback.
            scan_plan(p->active,row);
#endif
            json_array_append_new(p->rows,row);
            p->cursor=position+strlen(sql);
        }
        p->active=NULL;
        p->overhead+=now()-end;
    }
    return 0;
}

int profile_exec(sqlite3 *db,const char *sql,sqlite3_callback callback,void *arg,char **error,
                 const char *label,const char *file,const char *caller,int line){
    if(!trace)return sqlite3_exec(db,sql,callback,arg,error);
    json_t *source=sql_location(sql);
    Program program={.source=sql,.cursor=sql};
    if(source){
        program.rows=json_array();
        sqlite3_trace_v2(db,SQLITE_TRACE_STMT|SQLITE_TRACE_PROFILE,program_event,&program);
    }
    ProfilePages pages=profile_pages(db);
    double start=now();
    int rc=sqlite3_exec(db,sql,callback,arg,error);
    double elapsed=now()-start-program.overhead;
    if(source)sqlite3_trace_v2(db,0,NULL,NULL);
    json_t *row=record("exec",file,caller,line,label,elapsed);
    record_pages(row,pages,profile_pages(db));
    if(source){
        json_object_set_new(row,"source",source);
        json_object_set_new(row,"statements",program.rows);
    }
    return rc;
}

// Map unquoted names from our own schema, including the base schema.sql.
static void definition(json_t *item,const char *kind,const char *name){
    size_t n=strlen(kind),len=strlen(name);
    for(size_t i=0;i<sizeof files/sizeof *files;i++){
        const char *line=files[i].sql;
        while((line=strstr(line,"CREATE "))){
            const char *start=line;
            line+=7;
            if(!strncmp(line,"UNIQUE ",7))line+=7;
            if(sqlite3_strnicmp(line,kind,(int)n)||line[n]!=' ')continue;
            line+=n+1;
            if(!strncmp(line,"IF NOT EXISTS ",14))line+=14;
            if(strncmp(line,name,len)||!strchr(" (\r\n\t",line[len]))continue;
            json_object_set_new(item,"source",json_pack("{s:s,s:i}","file",files[i].file,
                                "line",source_line(files[i].sql,start)));
            return;
        }
    }
}
static json_t *trigger_profile(const char *name){
    json_t *item=json_pack("{s:[],s:i}","plan","entries",0);
    definition(item,"trigger",name);
    return item;
}

// SQLite emits a "-- TRIGGER name" record for each invocation, before
// testing WHEN. A compiled trigger plan alone does not imply it ran.
static const char trigger_prefix[]="-- TRIGGER ";
typedef struct {json_t *all,*pending;} TriggerTrace;
static int trigger_event(unsigned event,void *context,void *statement,void *detail){
    (void)event;(void)statement;
    TriggerTrace *trace_info=context;
    const char *sql=detail;
    if(sql&&!strncmp(sql,trigger_prefix,sizeof trigger_prefix-1)){
        trace_info->pending=json_object_get(trace_info->all,sql+sizeof trigger_prefix-1);
        json_t *entries=json_object_get(trace_info->pending,"entries");
        if(entries)json_integer_set(entries,json_integer_value(entries)+1);
    }else if(trace_info->pending){
        // A failed WHEN can return directly to the next statement of an
        // outer trigger. Count only the first Trace opcode of this body.
        const char *first=json_string_value(json_object_get(trace_info->pending,"firstStatement"));
        if(first&&sql&&!strncmp(sql,"-- ",3)&&!strcmp(sql+3,first)){
            json_t *starts=json_object_get(trace_info->pending,"bodyStarts");
            json_integer_set(starts,json_integer_value(starts)+1);
        }
        trace_info->pending=NULL;
    }
    return 0;
}

static json_t *query_plan(sqlite3_stmt *st,json_t *triggers){
    sqlite3_stmt *explain=NULL;
    char *sql=sqlite3_mprintf("EXPLAIN QUERY PLAN %s",sqlite3_sql(st));
    json_t *plan=json_array(),*current=plan;
    if(sql&&sqlite3_prepare_v2(sqlite3_db_handle(st),sql,-1,&explain,NULL)==SQLITE_OK){
        while(sqlite3_step(explain)==SQLITE_ROW){
            const char *line=(const char *)sqlite3_column_text(explain,3);
            // SQLite can emit a nameless plan row for an internal foreign
            // key action. Its following searches belong to the statement.
            if(!line){current=plan;continue;}
            if(triggers&&!strncmp(line,trigger_prefix,sizeof trigger_prefix-1)){
                const char *name=line+sizeof trigger_prefix-1;
                json_t *item=trigger_profile(name);
                json_object_set_new(triggers,name,item);
                current=json_object_get(item,"plan");
            }else json_array_append_new(current,json_string(line));
        }
    }
    sqlite3_free(sql);
    sqlite3_finalize(explain);
    return plan;
}

static void tally(json_t *counts,const char *name,size_t length){
    json_t *count=json_object_getn(counts,name,length);
    if(count)json_integer_set(count,json_integer_value(count)+1);
    else json_object_setn_new(counts,name,length,json_integer(1));
}

// Both EXPLAIN and dbstat refer to the same B-trees. Point implicit
// UNIQUE indexes back to the table that declares the constraint.
static json_t *tree_info(sqlite3_stmt *st){
    const char *kind=(const char *)sqlite3_column_text(st,0);
    const char *name=(const char *)sqlite3_column_text(st,1);
    const char *table=(const char *)sqlite3_column_text(st,2);
    json_t *item=json_pack("{s:s,s:s}","type",kind,"table",table);
    if(sqlite3_column_int(st,3))definition(item,"table",table);
    else definition(item,kind,name);
    return item;
}

#ifdef CARGO_PROFILE_VM
// Column.P2 is the on-disk slot, not necessarily the declaration order.
// index_xinfo also knows the primary-key layout of WITHOUT ROWID tables.
static json_t *record_columns(sqlite3 *db,const char *name){
    sqlite3_stmt *st=NULL;
    const char *sql=
        "SELECT name FROM pragma_index_xinfo(?1,'main') ORDER BY seqno";
    json_t *columns=json_array();
    for(int i=0;i<2;i++){
        if(sqlite3_prepare_v2(db,sql,-1,&st,NULL)!=SQLITE_OK)break;
        sqlite3_bind_text(st,1,name,-1,SQLITE_STATIC);
        while(sqlite3_step(st)==SQLITE_ROW){
            const char *column=(const char *)sqlite3_column_text(st,0);
            json_array_append_new(columns,column?json_string(column):json_null());
        }
        sqlite3_finalize(st);
        if(json_array_size(columns))break;
        sql="SELECT name FROM pragma_table_xinfo(?1,'main') WHERE hidden<>2 ORDER BY cid";
    }
    return columns;
}
#endif

// OpenRead, ReopenIdx and OpenWrite identify a B-tree by its root page.
// Keep separate instructions even when SQLite reuses the same cursor.
static void tree_target(sqlite3_stmt *explain,json_t *targets,json_t *trigger,int program){
    if(sqlite3_column_int(explain,4)!=0)return; // main database only
    sqlite3_stmt *lookup=NULL;
    if(sqlite3_prepare_v2(sqlite3_db_handle(explain),
        "SELECT type,name,tbl_name,sql IS NULL FROM main.sqlite_schema WHERE rootpage=?",
        -1,&lookup,NULL)!=SQLITE_OK)return;
    sqlite3_bind_int(lookup,1,sqlite3_column_int(explain,3));
    if(sqlite3_step(lookup)==SQLITE_ROW){
        json_t *item=tree_info(lookup);
        const char *name=(const char *)sqlite3_column_text(lookup,1);
        json_object_set_new(item,"name",json_string(name));
#ifdef CARGO_PROFILE_VM
        json_object_set_new(item,"columns",record_columns(sqlite3_db_handle(explain),name));
#endif
        json_object_set_new(item,"address",json_integer(sqlite3_column_int(explain,0)));
        json_object_set_new(item,"opcode",json_string((const char *)sqlite3_column_text(explain,1)));
        json_object_set_new(item,"cursor",json_integer(sqlite3_column_int(explain,2)));
        json_object_set(item,"trigger",trigger);
        json_object_set_new(item,"program",json_integer(program));
        json_array_append_new(targets,item);
    }
    sqlite3_finalize(lookup);
}

// EXPLAIN shows where a view expands the same expression more than once.
// The ordinary build counts compiled instructions here. The optional
// VM build adds execution counters when the live statement is finalized.
static json_t *bytecode(sqlite3_stmt *st,json_t *triggers){
    sqlite3_stmt *explain=NULL;
    char *sql=sqlite3_mprintf("EXPLAIN %s",sqlite3_sql(st));
    json_t *opcodes=json_object(),*functions=json_object(),*trigger=json_null();
    json_t *reads=json_array(),*writes=json_array(),*callsites=json_array();
    int total=0,program=-1;
    if(sql&&sqlite3_prepare_v2(sqlite3_db_handle(st),sql,-1,&explain,NULL)==SQLITE_OK){
        while(sqlite3_step(explain)==SQLITE_ROW){
            const char *op=(const char *)sqlite3_column_text(explain,1);
            if(!op)continue;
            // EXPLAIN and bytecode() enumerate programs in the same order.
            // An anonymous foreign-key action can reuse a main cursor and address.
            if(!sqlite3_column_int(explain,0))program++;
            tally(opcodes,op,strlen(op));
            total++;
            if(!strcmp(op,"Init")){
                const char *label=(const char *)sqlite3_column_text(explain,5);
                json_decref(trigger);
                trigger=label&&!strncmp(label,trigger_prefix,sizeof trigger_prefix-1)?
                    json_string(label+sizeof trigger_prefix-1):json_null();
            }else if(!strcmp(op,"Trace")&&json_is_string(trigger)){
                json_t *item=json_object_get(triggers,json_string_value(trigger));
                const char *label=(const char *)sqlite3_column_text(explain,5);
                if(item&&!json_object_get(item,"firstStatement")&&label&&!strncmp(label,"-- ",3)){
                    json_object_set_new(item,"firstStatement",json_string(label+3));
                    json_object_set_new(item,"bodyStarts",json_integer(0));
                }
            }else if(!strcmp(op,"OpenWrite"))tree_target(explain,writes,trigger,program);
            else if(!strcmp(op,"OpenRead")||!strcmp(op,"ReopenIdx"))tree_target(explain,reads,trigger,program);
            else if(!strcmp(op,"Function")||!strcmp(op,"PureFunc")||!strcmp(op,"AggStep")){
                const char *name=(const char *)sqlite3_column_text(explain,5);
                if(!name)continue;
                size_t length=strcspn(name,"(");
                tally(functions,name,length);
                json_t *site=json_pack("{s:o,s:i,s:s,s:O,s:i}","name",json_stringn(name,length),
                    "address",sqlite3_column_int(explain,0),"opcode",op,"trigger",trigger,"program",program);
                // P1 marks constant arguments of scalar functions. An
                // aggregate step uses a separate register layout.
                if(strcmp(op,"AggStep"))json_object_set_new(site,"constantMask",
                    json_integer((uint32_t)sqlite3_column_int(explain,2)));
                json_array_append_new(callsites,site);
            }
        }
    }
    sqlite3_free(sql);
    sqlite3_finalize(explain);
    json_decref(trigger);
    return json_pack("{s:i,s:o,s:o,s:o,s:o,s:o}","instructions",total,"opcodes",opcodes,"functions",functions,
                     "functionSites",callsites,"reads",reads,"writes",writes);
}

#ifdef CARGO_PROFILE_VM
// Only report P1 on instructions where it names a cursor. In particular,
// never publish literal data or register contents from the live statement.
static bool uses_cursor(const char *op){
    static const char *const names[]={
        "OpenRead","OpenWrite","ReopenIdx","OpenDup","OpenAutoindex","OpenEphemeral","OpenPseudo","SorterOpen","VOpen",
        "Delete","IdxDelete","NewRowid","SeekEnd","RowCell","FinishSeek",
        "IdxInsert","Insert","SorterInsert","SorterSort","SorterNext","SorterData","RowData","ResetSorter",
        "Column","Rowid","IdxRowid","DeferredSeek","NullRow",
        "Rewind","Last","Next","Prev","SeekGE","SeekGT","SeekLE","SeekLT","SeekRowid",
        "IdxGE","IdxGT","IdxLE","IdxLT","Found","NotFound","NotExists","NoConflict"
    };
    for(size_t i=0;i<sizeof names/sizeof *names;i++)if(!strcmp(op,names[i]))return true;
    return false;
}

// Inspect the executed program, including any skipped branches. Preparing
// another copy of the SQL would lose the counters and bound parameters.
static json_t *execution(sqlite3_stmt *st){
    sqlite3_stmt *ops=NULL;
    if(sqlite3_prepare_v2(sqlite3_db_handle(st),
        "SELECT addr,opcode,nexec,ncycle,p1,p2,p3,subprog FROM bytecode(?1)",
        -1,&ops,NULL)!=SQLITE_OK)return NULL;
    json_t *instructions=json_array();
    json_t *programs=json_array(),*current=instructions;
    int rc=sqlite3_bind_pointer(ops,1,st,"stmt-pointer",NULL);
    if(rc==SQLITE_OK)while((rc=sqlite3_step(ops))==SQLITE_ROW){
        const char *op=(const char *)sqlite3_column_text(ops,1);
        // Triggers and foreign-key actions start another instruction
        // stream at address zero, with independent cursor numbers.
        const char *sub=(const char *)sqlite3_column_text(ops,7);
        if(sub&&!sqlite3_column_int(ops,0)){
            current=json_array();
            const char *name=!strncmp(sub,"TRIGGER ",8)?sub+8:NULL;
            json_array_append_new(programs,json_pack("{s:s?,s:o}","trigger",name,"operations",current));
        }
        json_t *item=json_pack("{s:i,s:s,s:I,s:I}","address",sqlite3_column_int(ops,0),"opcode",op,
            "runs",(json_int_t)sqlite3_column_int64(ops,2),"cycles",(json_int_t)sqlite3_column_int64(ops,3));
        if(op&&uses_cursor(op))json_object_set_new(item,"cursor",json_integer(sqlite3_column_int(ops,4)));
        // Only register numbers and record widths. Operands of unrelated
        // instructions can carry literal values instead of register IDs.
        if(op&&!strcmp(op,"Column")){
            json_object_set_new(item,"column",json_integer(sqlite3_column_int(ops,5)));
            json_object_set_new(item,"output",json_integer(sqlite3_column_int(ops,6)));
        }else if(op&&!strcmp(op,"MakeRecord")){
            json_object_set_new(item,"input",json_integer(sqlite3_column_int(ops,4)));
            json_object_set_new(item,"width",json_integer(sqlite3_column_int(ops,5)));
            json_object_set_new(item,"output",json_integer(sqlite3_column_int(ops,6)));
        }else if(op&&(!strcmp(op,"IdxInsert")||!strcmp(op,"SorterInsert")||!strcmp(op,"Insert")))
            json_object_set_new(item,"input",json_integer(sqlite3_column_int(ops,5)));
        json_array_append_new(current,item);
    }
    sqlite3_finalize(ops);
    if(rc!=SQLITE_DONE){json_decref(instructions);json_decref(programs);return NULL;}
    json_t *result=json_pack("{s:o,s:o}","operations",instructions,"subprograms",programs);
    scan_plan(st,result);
    return result;
}

// A batch may step the same prepared statement many times and finalize
// it in a different function. Keep the handle private to the trace pass.
typedef struct LiveQuery {
    sqlite3_stmt *st;
    json_t *code;
    struct LiveQuery *next;
} LiveQuery;
static LiveQuery *live_queries;

static void track_query(sqlite3_stmt *st,json_t *row){
    json_t *code=json_object_get(row,"bytecode");
    for(LiveQuery *q=live_queries;q;q=q->next){
        if(q->st!=st)continue;
        if(q->code!=code)q->code=NULL; // shared by different call sites
        return;
    }
    LiveQuery *q=malloc(sizeof *q);
    if(!q)return;
    *q=(LiveQuery){st,code,live_queries};
    live_queries=q;
}

int profile_finalize(sqlite3_stmt *st){
    LiveQuery **link=&live_queries;
    while(*link&&(*link)->st!=st)link=&(*link)->next;
    if(*link){
        LiveQuery *q=*link;
        *link=q->next;
        // A single report row can aggregate distinct prepared handles.
        // A partial set of counters would misrepresent their total cost.
        if(q->code)json_object_set_new(q->code,"execution",
            json_object_get(q->code,"execution")?json_null():execution(st));
        free(q);
    }
    return sqlite3_finalize(st);
}
#endif

// Optional, single-connection diagnostic. The first cache belongs to
// main. Temporary tables and sorters must not be assigned its page IDs.
typedef struct {unsigned hits,misses;} PageReads;
static struct {
    sqlite3_pcache_methods2 original;
    sqlite3_pcache *main;
    PageReads *pages;
    unsigned count;
    bool active;
    json_t *statement;
} pager;

static sqlite3_pcache *open_cache(int size,int extra,int purgeable){
    sqlite3_pcache *cache=pager.original.xCreate(size,extra,purgeable);
    if(!pager.main)pager.main=cache;
    return cache;
}

static sqlite3_pcache_page *fetch_page(sqlite3_pcache *cache,unsigned key,int create){
    if(!pager.active||cache!=pager.main||!create||key>pager.count)
        return pager.original.xFetch(cache,key,create);
    // A non-creating fetch pins a hit just as the original call would.
    // Retry misses with SQLite's own allocation policy. Never inspect data.
    sqlite3_pcache_page *page=pager.original.xFetch(cache,key,0);
    if(page)pager.pages[key].hits++;
    else{
        page=pager.original.xFetch(cache,key,create);
        if(page)pager.pages[key].misses++;
    }
    return page;
}

int profile_step(sqlite3_stmt *st,const char *file,const char *caller,int line){
    if(!trace)return sqlite3_step(st);
    json_t *row=record("sql",file,caller,line,sqlite3_sql(st),0);
    if(!json_object_get(row,"plan")){
        attach_source(row,sqlite3_sql(st));
        // EXPLAIN of a write can reset sqlite3_changes(). Run it before the write.
        json_t *triggers=json_object();
        json_object_set_new(row,"plan",query_plan(st,triggers));
        json_object_set_new(row,"bytecode",bytecode(st,triggers));
        if(json_object_size(triggers))json_object_set_new(row,"triggers",triggers);
        else json_decref(triggers);
        json_object_set_new(row,"rows",json_integer(0));
        json_object_set_new(row,"changes",json_integer(0));
        json_object_set_new(row,"stepPeakExtraBytes",json_integer(0));
    }
#ifdef CARGO_PROFILE_VM
    track_query(st,row);
#endif
    TriggerTrace events={.all=json_object_get(row,"triggers")};
    if(events.all)sqlite3_trace_v2(sqlite3_db_handle(st),SQLITE_TRACE_STMT,trigger_event,&events);
    // Include trigger and cascade work. With RETURNING, the statement
    // may only add its own rows to the counter at the final SQLITE_DONE.
    sqlite3_int64 changed=sqlite3_total_changes64(sqlite3_db_handle(st));
    ProfilePages pages=profile_pages(sqlite3_db_handle(st));
    sqlite3_int64 before=memory_start();
    pager.active=pager.pages&&!strcmp(caller,"read_rows");
    if(pager.active)pager.statement=row;
    double start=now();
    int rc=sqlite3_step(st);
    double elapsed=now()-start;
    pager.active=false;
    if(events.all)sqlite3_trace_v2(sqlite3_db_handle(st),0,NULL,NULL);
    json_int_t extra=sqlite3_memory_highwater(0)-before;
    record_pages(row,pages,profile_pages(sqlite3_db_handle(st)));
    json_t *peak=json_object_get(row,"stepPeakExtraBytes");
    if(extra>json_integer_value(peak))json_integer_set(peak,extra);
    json_t *rows=json_object_get(row,"rows"),*ms=json_object_get(row,"ms");
    json_real_set(ms,json_real_value(ms)+elapsed);
    if(rc==SQLITE_ROW)json_integer_set(rows,json_integer_value(rows)+1);
    json_t *changes=json_object_get(row,"changes");
    json_integer_set(changes,json_integer_value(changes)+sqlite3_total_changes64(sqlite3_db_handle(st))-changed);
    // sqlite3_changes counts orders alone, even when inserting an order
    // also fires triggers that create recipients and translation flags.
    if(rc==SQLITE_DONE&&!strcmp(caller,"insert_group")&&!sqlite3_stmt_readonly(st)){
        json_t *sizes=json_object_get(row,"insertedPerGroup");
        if(!sizes)json_object_set_new(row,"insertedPerGroup",sizes=json_object());
        char size[16];
        snprintf(size,sizeof size,"%d",sqlite3_changes(sqlite3_db_handle(st)));
        tally(sizes,size,strlen(size));
    }
    record_statement(row,st,1);
    return rc;
}

static void check(bool valid,const char *message){
    if(!valid){fprintf(stderr,"State profile failed: %s\n",message);exit(1);}
}

// Inspect the trees after timing. A root leaf has path "/" and each
// branch adds one slash. Overflow chains aren't levels of the tree.
static json_t *storage_profile(sqlite3 *db){
    if(!sqlite3_compileoption_used("ENABLE_DBSTAT_VTAB"))return json_null();
    sqlite3_stmt *st=NULL;
    check(sqlite3_prepare_v2(db,
        "WITH trees AS (SELECT name,count(*) pages,sum(pgsize) bytes,sum(payload) payload,sum(unused) unused,"
        " max(CASE WHEN pagetype='leaf' THEN length(path)-length(replace(path,'/','')) END) levels,"
        " sum(pagetype='leaf') leaves,sum(pagetype='overflow') overflow,"
        " sum(ncell) cells,sum(CASE WHEN pagetype='leaf' THEN ncell ELSE 0 END) leaf_cells FROM dbstat GROUP BY name) "
        "SELECT s.type,s.name,s.tbl_name,s.sql IS NULL,d.pages,d.bytes,d.payload,d.unused,d.levels,d.leaves,d.overflow,"
        "(SELECT wr FROM pragma_table_list WHERE schema='main' AND name=s.tbl_name),d.cells,d.leaf_cells "
        "FROM trees d JOIN main.sqlite_schema s ON s.name=d.name "
        "WHERE s.tbl_name NOT GLOB 'sqlite_*' ORDER BY d.bytes DESC,s.name",
        -1,&st,NULL)==SQLITE_OK,"prepare storage profile");
    json_t *trees=json_object();
    int rc;
    while((rc=sqlite3_step(st))==SQLITE_ROW){
        json_t *item=tree_info(st);
        const char *fields[]={"pages","bytes","payloadBytes","unusedBytes","levels","leaves","overflowPages"};
        for(size_t i=0;i<sizeof fields/sizeof *fields;i++)
            json_object_set_new(item,fields[i],json_integer(sqlite3_column_int64(st,4+(int)i)));
        // Ordinary table pages use interior cells only as separators.
        // Index B-trees (including WITHOUT ROWID) store actual keys there.
        bool without_rowid=sqlite3_column_int(st,11)!=0;
        bool index=without_rowid||!strcmp((const char *)sqlite3_column_text(st,0),"index");
        json_object_set_new(item,"tableWithoutRowid",json_boolean(without_rowid));
        json_object_set_new(item,"entries",json_integer(sqlite3_column_int64(st,index?12:13)));
        json_object_set_new(trees,(const char *)sqlite3_column_text(st,1),item);
    }
    check(rc==SQLITE_DONE&&json_object_size(trees)>0,"read storage profile");
    sqlite3_finalize(st);
    return trees;
}

static void enable_page_reads(void){
    check(sqlite3_config(SQLITE_CONFIG_GETPCACHE2,&pager.original)==SQLITE_OK,"get SQLite page cache");
    sqlite3_pcache_methods2 methods=pager.original;
    methods.xCreate=open_cache;
    methods.xFetch=fetch_page;
    check(sqlite3_config(SQLITE_CONFIG_PCACHE2,&methods)==SQLITE_OK,"install page counters");
    check(sqlite3_compileoption_used("ENABLE_DBSTAT_VTAB"),"--page-reads requires SQLite dbstat");
}

static void size_page_reads(sqlite3 *db){
    sqlite3_stmt *st=NULL;
    check(sqlite3_prepare_v2(db,"PRAGMA main.page_count",-1,&st,NULL)==SQLITE_OK&&
          sqlite3_step(st)==SQLITE_ROW&&sqlite3_column_int(st,0)>0,"count fixture pages");
    pager.count=(unsigned)sqlite3_column_int(st,0);
    sqlite3_finalize(st);
    pager.pages=calloc((size_t)pager.count+1,sizeof *pager.pages);
    check(pager.pages!=NULL,"allocate page counters");
}

static void attach_page_reads(sqlite3 *db,json_t *storage){
    // The varied fixture is immutable throughout the read profile. Map
    // page numbers back to tables only after the statement has finished.
    sqlite3_stmt *st=NULL;
    check(pager.statement&&sqlite3_prepare_v2(db,"SELECT name,pageno FROM dbstat",-1,&st,NULL)==SQLITE_OK,
          "prepare page attribution");
    json_t *reads=json_object();
    unsigned hits=0,misses=0;
    int rc;
    while((rc=sqlite3_step(st))==SQLITE_ROW){
        unsigned key=(unsigned)sqlite3_column_int(st,1);
        check(key<=pager.count,"unexpected page number");
        PageReads page=pager.pages[key];
        if(!page.hits&&!page.misses)continue;
        const char *name=(const char *)sqlite3_column_text(st,0);
        json_t *item=json_object_get(reads,name);
        if(!item){
            json_t *tree=json_object_get(storage,name);
            check(tree!=NULL,"missing schema owner");
            item=json_pack("{s:O,s:O,s:i,s:i,s:i,s:i}","table",json_object_get(tree,"table"),
                "source",json_object_get(tree,"source"),"hits",0,"misses",0,"distinct",0,"repeatedMisses",0);
            json_object_set_new(reads,name,item);
        }
        add_counter(item,"hits",page.hits);
        add_counter(item,"misses",page.misses);
        add_counter(item,"distinct",1);
        if(page.misses)add_counter(item,"repeatedMisses",page.misses-1);
        hits+=page.hits;
        misses+=page.misses;
    }
    sqlite3_finalize(st);
    json_t *counts=json_object_get(pager.statement,"pages");
    check(rc==SQLITE_DONE&&hits==json_integer_value(json_object_get(counts,"hits"))&&
          misses==json_integer_value(json_object_get(counts,"misses")),"SQLite page totals disagree");
    json_object_set_new(pager.statement,"pageReads",reads);
    free(pager.pages);
    pager.pages=NULL;
    pager.statement=NULL;
}

static sqlite3 *fixture(int count,int loaded,int payments,int charge){
    static const char schema[]={
#embed "../schema.sql" suffix(,)
    0};
    sqlite3 *db=NULL;
    // Match the server's one owner per connection in the native profile.
    int flags=SQLITE_OPEN_READWRITE|SQLITE_OPEN_CREATE|SQLITE_OPEN_NOMUTEX;
    check(sqlite3_open_v2(pager.original.xFetch?"":":memory:",&db,flags,NULL)==SQLITE_OK,"open");
    check(sqlite3_db_config(db,SQLITE_DBCONFIG_TRIGGER_EQP,1,NULL)==SQLITE_OK,"trigger plans");
    check(sqlite3_exec(db,schema,NULL,NULL,NULL)==SQLITE_OK,"schema");
    check(sqlite3_exec(db,"INSERT INTO shipment(id,gross,tare,charge,sample) VALUES(1,1000,0,500,'')",
                       NULL,NULL,NULL)==SQLITE_OK&&init_store(db)==200,"init");
    if(!count)return db;
    char *sql=sqlite3_mprintf(
        "BEGIN;WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<%d)"
        " INSERT INTO orders(id,ordered_at,cny,tracking,title,variant,original,sku,qty,carrier,image_path,who,grams,cost,currency)"
        " SELECT 'item-'||i,'2026-03-31 13:15:12',3990,'TRACK'||i,'Товар '||i,'Orange','商品','',1,'ZTO','demo.png',"
        " 'Test',CASE WHEN i%%2=0 THEN 100 END,1816,'BYN' FROM n;"
        "INSERT INTO loads(id,name,gross,tare,charge,created) VALUES(1,'Test',%d,0,%d,'2026-04-04 10:00:00');"
        "INSERT INTO load_items SELECT id,1 FROM orders WHERE position<=%d;"
        "INSERT INTO bank_operations(id,day,posted,amount,byn,fee,retail,source,copy)"
        " SELECT position,'2026-03-31','2026-04-02',-cny,-cost,0,1,1,position FROM orders WHERE position<=%d;"
        "INSERT INTO bank_links SELECT id,position,'repeat',cost FROM orders WHERE position<=%d;COMMIT;",
        count,loaded?loaded*100:1000,charge,loaded,payments,payments);
    int rc=sqlite3_exec(db,sql,NULL,NULL,NULL);
    sqlite3_free(sql);
    check(rc==SQLITE_OK,sqlite3_errmsg(db));
    return db;
}

static int compare(const void *a,const void *b){
    double x=*(const double *)a,y=*(const double *)b;
    return (x>y)-(x<y);
}

enum { runs=7 };
// Keep every input column live, including fields supplied by LEFT JOINs.
// COUNT(*) alone would allow SQLite to skip part of the production query.
static void count_row(sqlite3_context *ctx,int argc,sqlite3_value **argv){
    (void)argc;(void)argv;
    sqlite3_result_int(ctx,1);
}

static double median(const double *times){
    double ordered[runs];
    memcpy(ordered,times,sizeof ordered);
    qsort(ordered,runs,sizeof(double),compare);
    return ordered[runs/2];
}

static json_t *series(const double *times){
    json_t *samples=json_array();
    for(int i=0;i<runs;i++)json_array_append_new(samples,json_real(times[i]));
    return samples;
}

static json_t *sample_times(const double *times){
    return json_pack("{s:o,s:f}","samplesMs",series(times),"medianMs",median(times));
}

typedef struct { double wall[runs],cpu[runs]; } RowTimes;

static double thread_clock(void){
#ifdef CLOCK_THREAD_CPUTIME_ID
    struct timespec t;
    if(clock_gettime(CLOCK_THREAD_CPUTIME_ID,&t)==0)
        return (double)t.tv_sec*1000+(double)t.tv_nsec/1000000;
#endif
    return -1;
}

static void row_end(RowTimes *times,int pass,double start,double cpu){
    double end=now(),used=thread_clock();
    if(pass<0)return;
    times->wall[pass]=end-start;
    times->cpu[pass]=cpu>=0&&used>=cpu?used-cpu:-1;
}

static json_t *row_samples(const RowTimes *times){
    json_t *samples=sample_times(times->wall);
    double off[runs];
    for(int i=0;i<runs;i++){
        if(times->cpu[i]<0)return samples;
        double gap=times->wall[i]-times->cpu[i];
        off[i]=gap>0?gap:0;
    }
    json_object_set_new(samples,"cpuSamplesMs",series(times->cpu));
    json_object_set_new(samples,"cpuMs",json_real(median(times->cpu)));
    json_object_set_new(samples,"offCpuMs",json_real(median(off)));
    return samples;
}

// Keep pairs aligned even when the order of the variants alternates.
static void row_difference(json_t *probe,const char *wall_key,const char *cpu_key,
                           const RowTimes *a,const RowTimes *b){
    double wall[runs],cpu[runs];
    bool measured=true;
    for(int i=0;i<runs;i++){
        wall[i]=a->wall[i]-b->wall[i];
        if(a->cpu[i]<0||b->cpu[i]<0)measured=false;
        cpu[i]=a->cpu[i]-b->cpu[i];
    }
    json_object_set_new(probe,wall_key,json_real(median(wall)));
    if(measured)json_object_set_new(probe,cpu_key,json_real(median(cpu)));
}

// Describe only widths in a verified UTF-8 table, outside the samples.
// Count non-overlapping groups of eight bytes within same-width runs.
static json_t *text_shape(const char *body,size_t bytes){
    json_int_t widths[5]={0},ascii=0,pairs=0;
    size_t prior=0,run=0;
    for(size_t i=0;i<bytes;){
        unsigned char c=(unsigned char)body[i];
        size_t width=c<0x80?1:c<0xe0?2:c<0xf0?3:4;
        widths[width]++;
        run=width==prior?run+1:1;
        if(width==1&&run%8==0)ascii++;
        if(width==2&&run%4==0)pairs++;
        prior=width;
        i+=width;
    }
    return json_pack("{s:I,s:I,s:I,s:I,s:I,s:I}","oneByte",widths[1],"twoByte",widths[2],
        "threeByte",widths[3],"fourByte",widths[4],"asciiWords",ascii,"twoByteWords",pairs);
}

// Compare the application's checked copy with Jansson's checked and raw
// copies of the same aggregate, outside the database timings.
static void profile_row_copy(sqlite3_stmt *st,json_t *probe){
    const char *body=(const char *)sqlite3_column_text(st,0);
    size_t bytes=(size_t)sqlite3_column_bytes(st,0);
    check(body!=NULL,"row copy input");
    RowTimes times[3];
    for(int pass=-1;pass<runs;pass++){
        for(int j=0;j<3;j++){
            int k=(pass+3+j)%3;
            double begin=now(),cpu=thread_clock();
            json_t *copy=k==0?json_stringn(body,bytes):k==1?json_stringn_nocheck(body,bytes):copy_table(body,bytes);
            row_end(&times[k],pass,begin,cpu);
            check(copy&&json_string_length(copy)==bytes&&!memcmp(body,json_string_value(copy),bytes),"row copy");
            json_decref(copy);
        }
    }
    json_object_set_new(probe,"checkedCopy",row_samples(&times[0]));
    json_object_set_new(probe,"rawCopy",row_samples(&times[1]));
    json_object_set_new(probe,"tableCopy",row_samples(&times[2]));
    row_difference(probe,"validationMs","validationCpuMs",&times[0],&times[1]);
    row_difference(probe,"tableValidationMs","tableValidationCpuMs",&times[2],&times[1]);
    json_object_set_new(probe,"utf8",text_shape(body,bytes));
}

// Replay one rows-v1 SELECT outside the application timings. Keep its
// second aggregate (manual purchases or payment channels) intact.
static void row_encoding(sqlite3 *db,json_t *report,const char *caller,const char *metric){
    json_t *row;
    size_t i;
    json_array_foreach(json_object_get(report,"sql"),i,row){
        if(strcmp(json_string_value(json_object_get(row,"caller")),caller))continue;
        const char *sql=json_string_value(json_object_get(row,"statement"));
        const char *group=strstr(sql,"group_concat(");
        check(group!=NULL,"row array aggregate");
        const char *tail=group+strlen("group_concat(");
        const char *row_start=strstr(tail,"SELECT json_array(");
        check(row_start!=NULL,"row array expression");
        row_start+=strlen("SELECT ");
        // SUM, like group_concat, returns NULL for no rows. This preserves
        // the COALESCE branch in the instruction count for empty lists.
        char *control=sqlite3_mprintf("%.*ssum(%.*scount_row(%s",(int)(group-sql),sql,
                                      (int)(row_start-tail),tail,row_start+strlen("json_array("));
        sqlite3_stmt *st[2];
        check(control&&sqlite3_create_function(db,"count_row",-1,SQLITE_UTF8|SQLITE_DETERMINISTIC,
              NULL,count_row,NULL,NULL)==SQLITE_OK&&sqlite3_prepare_v2(db,sql,-1,&st[0],NULL)==SQLITE_OK&&
              sqlite3_prepare_v2(db,control,-1,&st[1],NULL)==SQLITE_OK,"prepare row encoding comparison");
        sqlite3_free(control);
        json_t *plan=query_plan(st[1],NULL);
        check(json_equal(plan,json_object_get(row,"plan")),"row comparison plan");
        json_decref(plan);
        int steps=(int)json_integer_value(json_object_get(row,"vmSteps"));
        RowTimes times[2];
        for(int pass=-1;pass<runs;pass++){
            for(int j=0;j<2;j++){
                int k=(pass%2)?1-j:j;
                double begin=now(),cpu=thread_clock();
                int rc=sqlite3_step(st[k]);
                row_end(&times[k],pass,begin,cpu);
                check(rc==SQLITE_ROW&&sqlite3_stmt_status(st[k],SQLITE_STMTSTATUS_VM_STEP,1)==steps,
                      "row comparison execution");
                if(pass+1<runs)check(sqlite3_reset(st[k])==SQLITE_OK,"reset comparison");
            }
        }
        int bytes=sqlite3_column_bytes(st[0],0);
        json_t *probe=json_pack("{s:i,s:i,s:i,s:i,s:o,s:o}",
            "items",sqlite3_column_int(st[1],0),"bytes",bytes+2,"joinedBytes",bytes,"vmSteps",steps,
            "withJson",row_samples(&times[0]),"withoutJson",row_samples(&times[1]));
        row_difference(probe,"deltaMs","deltaCpuMs",&times[0],&times[1]);
        profile_row_copy(st[0],probe);
        json_object_set_new(row,metric,probe);
        sqlite3_finalize(st[0]);sqlite3_finalize(st[1]);
        return;
    }
    check(false,"missing compact query");
}

static void start_trace(void){
    trace=json_pack("{s:[],s:[],s:[],s:[],s:[],s:[],s:[]}","sql","prepare","bindText","exec","jsonPack","allocation","buffers");
}

static json_t *finish_trace(double *times){
#ifdef CARGO_PROFILE_VM
    while(live_queries){
        LiveQuery *next=live_queries->next;
        free(live_queries);
        live_queries=next;
    }
#endif
    json_t *report=trace,*samples=sample_times(times);
    trace=NULL;
    json_object_set_new(report,"allocationSites",sites);
    sites=NULL;
    json_object_update(report,samples);
    json_decref(samples);
    return report;
}

static json_t *report_fixture(sqlite3 *db,int owned){
    check(accounts_init(db)==200,"accounts");
    Account account={.root=true,.space="000000000000000000000000"};
    char *sql=sqlite3_mprintf(
        "INSERT INTO accounts(login,password_hash,space,super) VALUES('fixture','','%s',1);"
        "UPDATE orders SET who='Other' WHERE position>%d;"
        "INSERT INTO recipient_payments(name,day,amount,note) VALUES('Test','2026-04-04',125,'');",
        account.space,owned);
    check(sqlite3_exec(db,sql,NULL,NULL,NULL)==SQLITE_OK,"recipient data");
    sqlite3_free(sql);
    json_t *request=json_pack("{s:s}","name","Test"),*link=NULL;
    check(personal_link(db,&account,request,&link)==200,"test report link");
    json_decref(request);
    return link;
}

static void check_report(json_t *out,int owned,int loaded,int charge){
    json_t *items=json_object_get(out,"items");
    check(json_array_size(items)==(size_t)owned&&json_integer_value(json_object_get(out,"paid"))==125,"recipient totals");
    check(json_object_size(json_object_get(out,"loads"))==(size_t)(loaded&&owned),"recipient loads");
    json_t *row;
    size_t i;
    json_array_foreach(items,i,row){
        char title[48];
        snprintf(title,sizeof title,"Товар %zu",i+1);
        const char *label=json_string_value(json_object_get(row,"title"));
        check(label&&!strcmp(label,title)&&!json_object_get(row,"who"),"recipient items");
        check(json_is_integer(json_object_get(row,"delivery"))==(i<(size_t)loaded&&i%2==1),"measured delivery");
        if(i<(size_t)loaded&&i%2==1){
            int measured=loaded/2;
            int64_t total=((int64_t)charge*measured+loaded/2)/loaded;
            int64_t expected=total/measured+((int64_t)i/2<total%measured);
            check(json_integer_value(json_object_get(row,"delivery"))==expected,"shared delivery rounding");
        }
    }
}

// Consume the extra trace response in insertion order. Removing a field
// releases its references; shared values survive until their last owner.
static void profile_fields(json_t *out){
    json_t *fields=json_object(),*value;
    json_object_set_new(trace,"fields",fields);
    bool rows=json_integer_value(json_object_get(out,"rowFormat"))==1;
    const char *key;
    void *next;
    json_object_foreach_safe(out,next,key,value){
        bool packed=!strcmp(key,"ledger")||!strcmp(key,"bankLinks")||!strcmp(key,"bankChannels")||!strcmp(key,"orders")||
                    !strcmp(key,"saved")||!strcmp(key,"manual")||!strcmp(key,"pdd")||!strcmp(key,"items")||
                    !strcmp(key,"arrivals")||!strcmp(key,"parcelStatuses")||!strcmp(key,"marketDetails")||
                    !strcmp(key,"payments")||!strcmp(key,"creditLinks");
        double start=now();
        char *encoded=packed?NULL:json_dumps(value,JSON_COMPACT|JSON_ENCODE_ANY);
        double elapsed=packed?0:now()-start;
        bool joined=rows&&(!strcmp(key,"orders")||!strcmp(key,"ledger"));
        char *array=joined?sqlite3_mprintf("[%s]",json_string_value(value)):NULL;
        const char *body=joined?array:packed?json_string_value(value):encoded;
        check(body!=NULL,"field JSON");
        json_t *field=json_pack("{s:I,s:f,s:s}","bytes",(json_int_t)strlen(body),"encodeMs",elapsed,
                                "encoder",packed?"sqlite":"jansson");
        if(joined)json_object_set_new(field,"joinedBytes",json_integer((json_int_t)json_string_length(value)));
        json_t *decoded=packed?json_loads(body,JSON_REJECT_DUPLICATES,NULL):value;
        check(decoded!=NULL,"encoded field");
        if(json_is_array(decoded)||json_is_object(decoded)){
            size_t items=json_is_array(decoded)?json_array_size(decoded):json_object_size(decoded);
            json_object_set_new(field,"items",json_integer((json_int_t)items));
        }
        if(packed)json_decref(decoded);
        sqlite3_free(array);
        free(encoded);
        json_object_set_new(fields,key,field);
        start=now();
        int rc=json_object_del(out,key);
        double released=now()-start;
        check(!rc,"release field");
        json_object_set_new(field,"releaseMs",json_real(released));
    }
}

// Every ten purchases share a day. There are two commercial lines whose
// first boxes are signed. Only the first has a second box in transit.
// The third line has lost its first box and needs an additional alias.
static sqlite3 *seed_read_database(int count,const char *seed,bool shuffled,int weighed){
    sqlite3 *db=fixture(0,0,0,500);
    char *sql=sqlite3_mprintf("CREATE TEMP TABLE profile_size AS SELECT %d AS total,%d AS shuffled,%d AS weighed",
                               count,shuffled,weighed);
    check(sql&&sqlite3_exec(db,sql,NULL,NULL,NULL)==SQLITE_OK,"read fixture size");
    sqlite3_free(sql);
    check(sqlite3_exec(db,seed,NULL,NULL,NULL)==SQLITE_OK,"read fixture");
    return db;
}

static sqlite3 *mixed_sync(int count){
    static const char seed[]={
#embed "mixed-sync.sql" suffix(,)
    0};
    return seed_read_database(count,seed,false,0);
}

// Drop one Jansson allocation at a time. A failed cache insertion may
// simply leave the response uncached, but no partial plan can be sent.
static void *fail_once(size_t size){
    return drop_allocation()?NULL:malloc(size);
}
static void check_sync_encoding(json_t *data){
    char *body=encode_pdd(data);
    json_t *plan=json_is_string(data)?json_loads(json_string_value(data),JSON_REJECT_DUPLICATES,NULL):json_incref(data);
    check(json_is_object(plan),"decoded sync plan");
    char *reference=json_dumps(plan,JSON_COMPACT);
    check(body&&reference&&!strcmp(body,reference),"sync encoding differs from Jansson");
    json_decref(plan);free(body);free(reference);
}
static void check_sync_strings(void){
    char long_id[8192];
    memset(long_id,'7',sizeof long_id-1);
    long_id[sizeof long_id-1]=0;
    const char *ids[]={long_id,"商品","quote\"","slash\\","line\n","tab\t",""};
    for(size_t i=0;i<sizeof ids/sizeof *ids;i++){
        json_t *data=json_pack("{s:{s:s,s:b,s:b}}",ids[i],"day","2026-01-02","refresh",1,"refunded",1);
        check_sync_encoding(data);
        json_decref(data);
    }
    json_t *data=json_pack("{s:{s:s,s:b}}","item-1","day","2026-\"\n-01","refresh",0);
    check_sync_encoding(data);
    json_t *plan=json_object_get(data,"item-1");
    json_object_set_new(plan,"day",json_string("2026-01-01"));
    json_object_set_new(plan,"other",json_integer(1));
    check_sync_encoding(data);
    json_decref(data);
}
// Exercise the streaming encoder, including punctuation in legacy dates.
// Safe ASCII must not allocate a Jansson string and dump for every row.
static void check_sync_quotes(void){
    sqlite3 *db=mixed_sync(14);
    sqlite3_stmt *update=NULL;
    check(sqlite3_prepare_v2(db,"UPDATE orders SET ordered_at=?",-1,&update,NULL)==SQLITE_OK,"date fixture");
    json_int_t baseline=0;
    for(int i=0;i<128;i++){
        char day[]="2025-01-02";
        if(i)day[4]=(char)i;
        check(sqlite3_bind_text(update,1,day,-1,SQLITE_TRANSIENT)==SQLITE_OK&&
              sqlite3_step(update)==SQLITE_DONE&&sqlite3_reset(update)==SQLITE_OK,"change sync date");
        Allocations counts={0};
        json_t *out=NULL;
        collect=&counts;
        int rc=read_pdd(db,&out);
        collect=NULL;
        check(rc==200&&json_is_string(out),"encoded date");
        if(!i)baseline=counts.calls;
        if(i>=32&&i<127&&i!='"'&&i!='\\')check(counts.calls==baseline,"extra allocations for printable date");
        json_t *plan=json_loads(json_string_value(out),JSON_REJECT_DUPLICATES,NULL);
        const char *actual=json_string_value(json_object_get(json_object_get(plan,"item-5"),"day"));
        check(actual&&!strcmp(actual,day),"escaped date round trip");
        json_decref(plan);
        check_sync_encoding(out);
        json_decref(out);
    }
    sqlite3_finalize(update);
    check(sqlite3_close(db)==SQLITE_OK,"close date fixture");
}
static void check_sync_memory(sqlite3 *db,size_t count){
    json_t *expected=NULL;
    check(read_pdd(db,&expected)==200&&expected,"full sync plan");
    check(json_is_string(expected),"encoded sync plan");
    json_t *plan=json_loads(json_string_value(expected),JSON_REJECT_DUPLICATES,NULL);
    check(json_is_object(plan)&&json_object_size(plan)==count,"aggregate plan size");
    if(count==16){
        json_t *first=json_object_get(plan,"tb-00000000000000000000000000000001");
        const char *day=json_string_value(json_object_get(first,"day"));
        check(day&&!strcmp(day,"2025-01-02")&&json_is_true(json_object_get(first,"refresh")),"preserve first box day");
        const char *quoted=json_string_value(json_object_get(json_object_get(plan,"item-5"),"day"));
        check(quoted&&!strcmp(quoted,"02\"\n商品"),"escaped sync date");
    }
    json_decref(plan);
    remaining=1;
    check(!encode_pdd(expected)&&!remaining,"failed plan buffer must not return a partial response");
    check_sync_encoding(expected);
    size_t i=0;
    do{
        remaining=++i;
        json_t *out=NULL;
        json_set_alloc_funcs(fail_once,free);
        int rc=read_pdd(db,&out);
        json_set_alloc_funcs(count_malloc,free);
        if(!((rc==500&&!out)||(rc==200&&json_equal(expected,out)))){
            fprintf(stderr,"incomplete sync response at allocation %zu (status %d)\n",i,rc);
            exit(1);
        }
        json_decref(out);
    }while(!remaining);
    remaining=0;
    json_decref(expected);
    check(sqlite3_close(db)==SQLITE_OK,"close");
    printf("PASS %zu sync allocation failures\n",i-1);
}

static json_t *manual_input(int count);
typedef int (*EditAction)(sqlite3 *,json_t *,json_t **);
static sqlite3 *edit_fixture(EditAction edit){
    sqlite3 *db=fixture(4,4,0,500);
    if(edit==save_manual)check(sqlite3_exec(db,
        "INSERT INTO manual_items VALUES('item-1','mp-12345678901234567890123456789012','shop','ref','')",
        NULL,NULL,NULL)==SQLITE_OK,"manual fixture");
    if(edit==allocate_refund)check(sqlite3_exec(db,
        "INSERT INTO bank_operations VALUES(11,'2026-03-31','2026-04-04',3990,1816,0,1,1,1);"
        "INSERT INTO bank_credit_links VALUES(11,'item-1',201,0);"
        "INSERT INTO bank_operations VALUES(12,'2026-04-01','2026-04-04',3990,1816,0,1,1,1);"
        "INSERT INTO bank_credit_links VALUES(12,'item-1',1615,1)",NULL,NULL,NULL)==SQLITE_OK,"refund fixture");
    return db;
}

static void check_edit_memory(EditAction edit,const char *label,json_t *input){
    sqlite3 *db=edit_fixture(edit);
    json_t *expected=NULL,*after=NULL;
    check(edit(db,input,&expected)==200&&read_state(db,&after,true)==200,"edit reference");
    check(sqlite3_close(db)==SQLITE_OK,"close");
    size_t i=0;
    do{
        db=edit_fixture(edit);
        json_t *before=NULL,*out=NULL,*actual=NULL;
        check(read_state(db,&before,true)==200,"before edit");
        remaining=++i;
        json_set_alloc_funcs(fail_once,free);
        int rc=edit(db,input,&out);
        json_set_alloc_funcs(count_malloc,free);
        size_t left=remaining;
        remaining=0;
        check(read_state(db,&actual,true)==200,"after edit");
        if(!((rc==500&&!out&&json_equal(before,actual))||
             (rc==200&&json_equal(out,expected)&&json_equal(after,actual)))){
            fprintf(stderr,"inconsistent %s at allocation %zu (status=%d)\n",label,i,rc);
            exit(1);
        }
        json_decref(before);json_decref(out);json_decref(actual);
        check(sqlite3_close(db)==SQLITE_OK,"close");
        if(left)break;
    }while(true);
    json_decref(input);json_decref(expected);json_decref(after);
    printf("PASS %zu %s allocation failures\n",i-1,label);
}

enum ReadFixture { FullState, CompactState, RecipientReport };
static void check_table_bytes(const char *text,size_t bytes){
    json_t *expected=json_stringn(text,bytes),*actual=copy_table(text,bytes);
    check(expected?actual&&json_string_length(actual)==bytes&&!memcmp(text,json_string_value(actual),bytes):!actual,
          "bulk table UTF-8 differs from Jansson");
    json_decref(expected);json_decref(actual);
}
static void check_table_text(void){
    // Include every possible leading/second byte and truncated sequences,
    // both inside a word and at the very end of a buffer.
    char text[32]="1234567890123456789012345678901";
    for(unsigned a=0;a<256;a++)for(unsigned b=0;b<256;b++){
        text[15]=(char)a;text[16]=(char)b;text[17]=(char)0x80;text[18]=(char)0xbf;
        for(size_t length=16;length<=19;length++)check_table_bytes(text,length);
        check_table_bytes(text,sizeof text);
    }
    const char mixed[]="{\"Имя\":\"商品 📦 \u0800 \ud7ff \ue000 \U0010ffff\"}";
    for(size_t length=0;length<sizeof mixed;length++)check_table_bytes(mixed,length);
    for(size_t i=0;i<sizeof mixed-1;i++){
        char broken[sizeof mixed];
        memcpy(broken,mixed,sizeof mixed);
        broken[i]=(char)0xff;
        check_table_bytes(broken,sizeof mixed-1);
    }
    // At every alignment, try every byte in each slot of an eight-byte
    // word, including malformed leads, isolated tails and valid pairs.
    for(size_t offset=0;offset<8;offset++){
        char pairs[]="01234567Привет мир สินค้า 商品 📦";
        for(size_t i=8;i<16;i++){
            char save=pairs[i];
            for(unsigned byte=0;byte<=255;byte++){
                pairs[i]=(char)byte;
                check_table_bytes(pairs+offset,sizeof pairs-1-offset);
                check_table_bytes(pairs+offset,i+1-offset);
            }
            pairs[i]=save;
        }
    }
    puts("PASS bulk table UTF-8, boundary values and truncated sequences");
}
static int read_fixture(sqlite3 *db,enum ReadFixture kind,json_t **out){
    if(kind==RecipientReport)return read_recipient_report(db,"Test","Test",out);
    return read_state(db,out,kind==CompactState);
}
static void check_snapshot_memory(enum ReadFixture kind){
    // Missing weights include three purchases sharing a parcel, one
    // single purchase and one full refund excluded from the estimate.
    sqlite3 *db=fixture(10,10,4,500);
    check(sqlite3_exec(db,
        "UPDATE orders SET tracking='TRACK3' WHERE position IN (5,7);"
        "INSERT INTO waybills VALUES(1,'8777','123','{\"cost\":42}');"
        "INSERT INTO bank_operations VALUES(5,'2026-04-04','2026-04-04',100,45,0,1,1,1);"
        "INSERT INTO bank_credit_links VALUES(5,'item-1',45,1);"
        "INSERT INTO manual_items VALUES('item-2','batch','shop','reference','product');"
        "INSERT INTO recipient_payments(name,day,amount) VALUES('Test','2026-04-04',123);",
        NULL,NULL,NULL)==SQLITE_OK,sqlite3_errmsg(db));
    json_t *expected=NULL;
    check(read_fixture(db,kind,&expected)==200,"snapshot reference");
    if(kind==RecipientReport){
        // A single purchase fits, but the complete array exceeds the limit.
        json_t *out=NULL;
        int limit=sqlite3_limit(db,SQLITE_LIMIT_LENGTH,512);
        check(read_fixture(db,kind,&out)==500&&!out,"oversized report must not return a truncated table");
        sqlite3_limit(db,SQLITE_LIMIT_LENGTH,limit);
    }
    size_t i=0;
    do{
        remaining=++i;
        json_t *out=NULL;
        json_set_alloc_funcs(fail_once,free);
        int rc=read_fixture(db,kind,&out);
        json_set_alloc_funcs(count_malloc,free);
        if(!((rc==500&&!out)||(rc==200&&json_equal(out,expected)))){
            fprintf(stderr,"incomplete snapshot at allocation %zu (kind=%d status=%d)\n",i,kind,rc);
            exit(1);
        }
        check(sqlite3_get_autocommit(db),"read transaction released");
        json_decref(out);
    }while(!remaining);
    remaining=0;
    json_decref(expected);
    check(sqlite3_close(db)==SQLITE_OK,"close");
    printf("PASS %zu snapshot allocation failures (kind=%d)\n",i-1,kind);
}

static void check_encoded_memory(enum ReadFixture kind){
    sqlite3 *db=fixture(4,3,4,500);
    json_t *state=NULL;
    check(read_fixture(db,kind,&state)==200,"encoding fixture");
    if(kind==CompactState){
        // Force a second pass when the ordinary fields exceed the scratch space.
        char sample[8192];
        memset(sample,'x',sizeof sample);
        check(json_object_set_new(state,"sample",json_stringn(sample,sizeof sample))==0,"large state field");
    }
    char *(*encode)(json_t *)=kind==RecipientReport?encode_report:encode_state;
    char *expected=encode(state);
    check(expected!=NULL,"encoding reference");
    size_t i=0;
    do{
        remaining=++i;
        json_set_alloc_funcs(fail_once,free);
        char *body=encode(state);
        json_set_alloc_funcs(count_malloc,free);
        if(body&&strcmp(body,expected)){
            size_t pos=0;
            while(expected[pos]==body[pos])pos++;
            fprintf(stderr,"state encoding differs at allocation %zu offset %zu (%zu instead of %zu bytes)\n",
                    i,pos,strlen(body),strlen(expected));
            fprintf(stderr,"got %.36s instead of %.36s\n",body+pos,expected+pos);
            exit(1);
        }
        free(body);
    }while(!remaining);
    remaining=0;
    free(expected);
    json_decref(state);
    check(sqlite3_close(db)==SQLITE_OK,"close");
    printf("PASS %zu encoding allocation failures (kind=%d)\n",i-1,kind);
}

static void check_sync(json_t *out,int count,bool mixed,bool varied){
    json_t *days=json_object(),*row;
    const char *id;
    int active=0,refunded=0,position=0,descents=0;
    const char *previous=NULL;
    json_object_foreach(out,id,row){
        const char *day=json_string_value(json_object_get(row,"day"));
        json_t *refresh=json_object_get(row,"refresh"),*refund=json_object_get(row,"refunded");
        check(day&&strlen(day)==10&&json_is_boolean(refresh),"sync date and flag");
        check(json_object_size(row)==(refund?3:2)&&(!refund||(json_is_true(refund)&&json_is_false(refresh))),"sync fields");
        active+=json_is_true(refresh);
        refunded+=refund!=NULL;
        if(varied){
            ++position;
            check(strlen(id)==9&&!refund&&json_is_true(refresh)==(position%3!=0),"varied sync order");
            if(previous&&strcmp(previous,id)>0)descents++;
            previous=id;
        }
        json_object_set_new(days,day,json_true());
    }
    if(mixed){
        for(int i=0;i<count;i+=10){
            char key[48];
            snprintf(key,sizeof key,"tb-%032x",(unsigned)i/10);
            check(json_object_get(json_object_get(out,key),"refresh")==json_boolean(i+2<count),"second box");
            if(i+1<count){
                snprintf(key,sizeof key,"a8-%032x",(unsigned)i/10);
                check(json_is_false(json_object_get(json_object_get(out,key),"refresh")),"unrelated signed box");
            }
            if(i+3<count){
                snprintf(key,sizeof key,"dw-%032x",(unsigned)i/10);
                check(json_is_true(json_object_get(json_object_get(out,key),"refresh")),"orphan box alias");
            }
        }
    }else if(varied){
        check(position==count&&json_object_size(days)==(size_t)((count+39)/40),"varied purchase days");
        json_object_set_new(trace,"idDescents",json_integer(descents));
    }else check(active==count&&!refunded,"fresh purchases");
    json_object_set_new(trace,"days",json_integer((json_int_t)json_object_size(days)));
    json_object_set_new(trace,"refresh",json_integer(active));
    json_object_set_new(trace,"refunded",json_integer(refunded));
    json_decref(days);
}

static void check_catalog(json_t *data,int count,bool rows){
    json_t *items=rows?json_object():json_object_get(data,"pdd"),*row;
    if(rows){
        size_t i,j;
        json_t *box;
        json_array_foreach(json_object_get(data,"marketDetails"),i,row){
            const char *line=json_string_value(json_array_get(row,0));
            const char *key=json_string_value(json_array_get(row,4));
            json_t *boxes=json_array_get(row,5);
            check(line&&key&&json_array_size(row)==6&&json_array_size(boxes),"market line");
            json_array_foreach(boxes,j,box){
                const char *id=json_is_null(box)?line:json_string_value(box);
                check(id&&!json_object_get(items,id),"unique box ID");
                json_object_set_new(items,id,json_pack("{s:s,s:s,s:I,s:I}","line",line,"lineId",key,
                    "part",(json_int_t)j+1,"parts",(json_int_t)json_array_size(boxes)));
            }
        }
    }
    check(json_object_size(items)==(size_t)count,"catalog size");
    const char *id;
    int lines=0,split=0,renumbered=0;
    json_object_foreach(items,id,row){
        const char *line=json_string_value(json_object_get(row,"line"));
        const char *key=json_string_value(json_object_get(row,"lineId"));
        check(line&&key&&strlen(id)>=35&&!strncmp(id,line,35),"catalog identities");
        int i=atoi(key);
        bool omitted=i%8==0,two=i%4==0&&!omitted;
        int part=two&&id[35]?2:1;
        check(json_integer_value(json_object_get(row,"part"))==part&&
              json_integer_value(json_object_get(row,"parts"))==(two?2:1),"catalog parts");
        if(omitted)check(!strcmp(id+35,"-2")&&!json_object_get(items,line),"omitted first parcel");
        lines+=part==1;
        split+=part==2;
        renumbered+=omitted;
    }
    if(rows)json_decref(items);
    json_object_set_new(trace,"catalog",json_pack("{s:i,s:i,s:i}","lines",lines,"split",split,"renumbered",renumbered));
}

static json_t *payment_input(void){
    return json_pack("{s:i,s:s,s:s,s:s,s:I,s:s}","version",1,"action","payment","name","Test",
                     "day","2026-03-19","amount",(json_int_t)99999999999LL,"note","Оплата \"A\" \\ 🚚");
}

static void check_payments(json_t *reply,int count){
    json_t *rows=json_object_get(reply,"payments");
    check(json_integer_value(json_object_get(reply,"version"))==2&&
          json_array_size(rows)==(size_t)count+1,"payment history");
    sqlite3_int64 previous=count+2;
    const char *last="2026-03-19";
    size_t i;
    json_t *row;
    json_array_foreach(rows,i,row){
        const char *day=json_string_value(json_object_get(row,"day"));
        sqlite3_int64 id=json_integer_value(json_object_get(row,"id"));
        check(day&&id>0&&(strcmp(day,last)<0||(!strcmp(day,last)&&id<previous)),"payment order");
        check(i||id==count+1,"newest payment");
        check(json_integer_value(json_object_get(row,"amount"))==(i?(id%2?7:-5):99999999999LL)&&
              !strcmp(json_string_value(json_object_get(row,"name")),"Test")&&
              !strcmp(json_string_value(json_object_get(row,"note")),i?"Платёж":"Оплата \"A\" \\ 🚚"),"payment details");
        last=day;previous=id;
    }
}

enum Action { Read, ReadRows, VariedRows, Catalog, CatalogRows, Edit, Prices, Report, Sync, MixedSync, VariedSync, Payment };
static json_t *measure(sqlite3 *db,enum Action action,int count,int loaded,int charge,json_t *reference){
    bool edit=action==Edit||action==Prices;
    bool catalog=action==Catalog||action==CatalogRows,rows=action==ReadRows||action==CatalogRows||action==VariedRows;
    bool read=action==Read||catalog||rows;
    bool sync=action==Sync||action==MixedSync||action==VariedSync;
    int aliases=action==MixedSync?(count+6)/10:0;
    double times[runs],encoding[runs],release[runs],total[runs];
    Allocations build={0},encode={0};
    json_t *memory=NULL;
    size_t bytes=0;
    for(int i=-1;i<=runs;i++){
        // Keep the length of the payment history identical across runs.
        if(action==Payment&&i>=0)check(sqlite3_exec(db,
            "DELETE FROM recipient_payments WHERE id=(SELECT max(id) FROM recipient_payments);"
            "UPDATE shipment SET version=1",NULL,NULL,NULL)==SQLITE_OK,"reset payment");
        // Separate attribution from the warm-up and wall-clock measurements.
        if(i==runs)start_trace();
        // The short reply follows the full edit run, including its warm-up
        // and trace writes. Alternate prices across both sets of revisions.
        int revision=i+2+(action==Prices?runs+2:0);
        json_t *input=action==Payment?payment_input():json_pack("{s:i,s:{s:{s:s,s:i,s:s}}}","version",revision,
            "changes","item-1","who","Test","cost",1816+revision%2,"currency","BYN");
        if(action==Prices)json_object_set_new(input,"pricesOnly",json_true());
        json_t *out=NULL;
        sqlite3_int64 before=i<0?memory_start():0;
        begin_sample(i,&build);
        double start=now();
        int rc;
        if(action==Report)PROFILE_PHASE(personal_report,rc=personal_report(db,reference,&out));
        else if(action==Payment)PROFILE_PHASE(update_person,rc=update_person(db,input,&out));
        else if(sync)PROFILE_PHASE(read_pdd,rc=read_pdd(db,&out));
        else if(edit)PROFILE_PHASE(update_state,rc=update_state(db,input,&out));
        else PROFILE_PHASE(read_state,rc=read_state(db,&out,rows));
        double elapsed=now()-start;
        end_sample();
        if(i<0)memory=memory_end(before);
        json_decref(input);
        check(rc==200&&out,action==Payment?"update_person":action==Report?"personal_report":sync?"read_pdd":edit?"update_state":"read_state");
        begin_sample(i,&encode);
        start=now();
        char *body=read?encode_state(out):sync?encode_pdd(out):action==Report?encode_report(out):
                   action==Payment?encode_people(out):json_dumps(out,JSON_COMPACT);
        double encoded=now()-start;
        end_sample();
        check(body!=NULL,"JSON");
        bytes=strlen(body);
        if(i==runs&&sync){
            json_t *decoded=json_loads(body,JSON_REJECT_DUPLICATES,NULL);
            check(json_is_object(decoded)&&json_object_size(decoded)==(size_t)(count+aliases),"sync rows");
            check_sync(decoded,count,action==MixedSync,action==VariedSync);
            char *reference_body=json_dumps(json_is_string(out)?decoded:out,JSON_COMPACT);
            check(reference_body&&!strcmp(body,reference_body),"sync encoding differs from Jansson");
            free(reference_body);json_decref(decoded);
        }
        if(i==runs&&read){
            json_t *decoded=json_loads(body,JSON_REJECT_DUPLICATES,NULL);
            json_t *orders=json_object_get(decoded,"orders");
            check(json_is_array(json_object_get(decoded,"ledger"))&&json_array_size(orders)==(size_t)count&&
                  json_is_object(json_object_get(decoded,"manual")),"order response");
            if(rows){
                check(json_integer_value(json_object_get(decoded,"rowFormat"))==1,"compact response");
                size_t index;
                json_t *row,*membership=json_object();
                int descents=0;
                const char *previous=NULL;
                json_array_foreach(orders,index,row){
                    check(json_array_size(row)==25,"row length");
                    json_t *load=json_array_get(row,24);
                    if(!json_is_null(load)){
                        check(json_is_integer(load),"load ID");
                        json_object_set(membership,json_string_value(json_array_get(row,1)),load);
                    }
                    if(catalog)continue;
                    if(action==VariedRows){
                        const char *id=json_string_value(json_array_get(row,1));
                        check(id&&strlen(id)==9,"varied ID");
                        if(previous&&strcmp(previous,id)>0)descents++;
                        previous=id;
                        bool paid=index+1<(size_t)count;
                        check(json_is_integer(json_array_get(row,13))==paid&&
                              json_is_integer(json_array_get(row,15))==paid,"payment history");
                        check(json_is_integer(load)==((index+1)%5!=0),"partial load");
                        check(json_integer_value(json_array_get(row,21))==((index+1)%3!=0),"shipping status");
                        continue;
                    }
                    check(json_integer_value(json_array_get(row,13))==1816,"row price");
                    check(json_is_integer(json_array_get(row,12))==(index%2==1),"row weight");
                    check(json_is_integer(json_array_get(row,15))==(index<json_array_size(json_object_get(decoded,"ledger"))),"row debit");
                }
                check(json_object_size(membership)==(size_t)loaded,"load members");
                if(action==VariedRows)json_object_set_new(trace,"idDescents",json_integer(descents));
                json_object_set_new(trace,"assigned",json_integer(loaded));
                json_object_set_new(reference,"membership",membership);
            }else check(json_is_object(json_object_get(decoded,"bankLinks"))&&
                       json_object_size(json_object_get(decoded,"saved"))==(size_t)count,"order links");
            if(catalog)check_catalog(decoded,count,rows);
            json_decref(decoded);
        }
        if(action==Report){
            json_t *decoded=json_loads(body,JSON_REJECT_DUPLICATES,NULL);
            check_report(decoded,count,loaded,charge);
            json_decref(decoded);
        }
        if(action==Payment){
            json_t *decoded=json_loads(body,JSON_REJECT_DUPLICATES,NULL);
            check_payments(decoded,count);
            json_decref(decoded);
        }
        free(body);
        if(action==Prices){
            check(json_object_size(out)==2&&json_is_true(json_object_get(out,"deliveryUnchanged"))&&
                  json_integer_value(json_object_get(out,"version"))==revision+1,"price confirmation");
        }else if(!sync&&action!=Report&&action!=Payment){
            if(!rows)check(json_object_size(json_object_get(out,"membership"))==(size_t)loaded,"load members");
            check(edit?!json_object_get(out,"orders"):json_is_string(json_object_get(out,"orders")),"order field");
            check(json_integer_value(json_object_get(out,"version"))==(edit?i+3:catalog?2:1),"revision");
            const char *fields[]={"membership","delivery","estimatedGrams","loads"};
            for(size_t j=rows?1:0;j<sizeof fields/sizeof *fields;j++){
                const char *name=fields[j];
                json_t *value=json_object_get(out,name);
                if(!edit&&i==-1)json_object_set(reference,name,value);
                check(value&&json_equal(value,json_object_get(reference,name)),name);
            }
        }
        if(i==runs&&!sync)profile_fields(out);
        start=now();
        json_decref(out);
        double released=now()-start;
        if(i>=0&&i<runs){
            times[i]=elapsed;encoding[i]=encoded;release[i]=released;
            total[i]=elapsed+encoded+released;
        }
    }
    json_t *report=finish_trace(times);
    if(rows){
        row_encoding(db,report,"read_rows","orderEncoding");
        row_encoding(db,report,"read_ledger","ledgerEncoding");
    }
    if(read)json_object_set_new(report,"storage",storage_profile(db));
    if(pager.pages)attach_page_reads(db,json_object_get(report,"storage"));
    json_object_set_new(report,"connectionMutex",json_boolean(sqlite3_db_mutex(db)!=NULL));
    json_object_set_new(report,"sqliteMemory",memory);
    if(action==Report||sync)json_object_set_new(report,"items",json_integer(count+aliases));
    if(sync)json_object_set_new(report,"aliases",json_integer(aliases));
    qsort(encoding,runs,sizeof(double),compare);
    qsort(release,runs,sizeof(double),compare);
    qsort(total,runs,sizeof(double),compare);
    json_object_set_new(report,"encodeMs",json_real(encoding[runs/2]));
    json_object_set_new(report,"releaseMs",json_real(release[runs/2]));
    json_object_set_new(report,"responseMs",json_real(total[runs/2]));
    json_object_set_new(report,"allocations",json_pack("{s:o,s:o}",
        "build",allocation_totals(build),"encode",allocation_totals(encode)));
    json_object_set_new(report,"bytes",json_integer((json_int_t)bytes));
    return report;
}

// Isolate the native input and database writer from PDF extraction and
// matching orders. Omit the HTTP cache even on replay to measure both paths.
static json_t *measure_statement(int count,bool legacy,bool replay){
    json_t *list=json_array(),*preview=json_pack("{s:o,s:i}","rows",list,"skipped",0);
    json_t *row=json_pack("{s:s,s:s,s:i,s:i,s:i,s:b,s:b}","date","2026-03-31","posted","2026-04-02",
                          "cny",-3990,"byn",-1816,"fee",0,"retail",1,"pdd",!legacy);
    if(legacy)json_object_set_new(row,"market",json_string("taobao"));
    for(int i=0;i<count;i++)check(!json_array_append(list,row),"payment");
    json_decref(row);
    double times[runs],encoding[runs];
    Allocations counts={0};
    json_t *memory=NULL;
    bool unchanged=false;
    size_t bytes=0;
    int added=0;
    for(int i=-1;i<=runs;i++){
        sqlite3 *db=fixture(0,0,0,500);
        if(legacy||replay){
            char *sql=sqlite3_mprintf(
                "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<%d)"
                " INSERT INTO bank_operations SELECT i+100000,'2026-03-31','2026-04-02',-3990,-1816,0,1,%d,i FROM n",
                count,legacy?(replay?2:0):1);
            check(sqlite3_exec(db,sql,NULL,NULL,NULL)==SQLITE_OK,"statement history");
            sqlite3_free(sql);
        }
        if(i==runs)start_trace();
        sqlite3_int64 before=i<0?memory_start():0;
        begin_sample(i,&counts);
        int rc;
        StatementRows rows;
        json_t *out=NULL;
        double start=now();
        PROFILE_PHASE(encode_rows,rc=encode_rows(preview,"1",&rows));
        double encoded=now()-start;
        check(rc==200,"encode statement");
        start=now();
        PROFILE_PHASE(import_statement,rc=import_statement(db,&rows,"1",NULL,&out,&unchanged));
        double elapsed=now()-start;
        end_sample();
        if(i<0)memory=memory_end(before);
        if(i>=0&&i<runs){times[i]=elapsed;encoding[i]=encoded;}
        bytes=rows.bytes;
        free(rows.data);
        added=(int)json_integer_value(json_object_get(out,"added"));
        check(rc==200&&added==(legacy||replay?0:count)&&unchanged==replay,"statement changes");
        json_decref(out);
        sqlite3_stmt *check_rows=NULL;
        check(sqlite3_prepare_v2(db,"SELECT count(*),min(source),max(source),min(id-copy),max(id-copy),max(copy)"
                                  " FROM bank_operations",-1,&check_rows,NULL)==SQLITE_OK,"payment check");
        int source=legacy?2:1,offset=legacy||replay?100000:0;
        check(sqlite3_step(check_rows)==SQLITE_ROW&&sqlite3_column_int(check_rows,0)==count&&
              sqlite3_column_int(check_rows,1)==source&&sqlite3_column_int(check_rows,2)==source&&
              sqlite3_column_int(check_rows,3)==offset&&sqlite3_column_int(check_rows,4)==offset&&
              sqlite3_column_int(check_rows,5)==count,"payment identity and multiplicity");
        sqlite3_finalize(check_rows);
        check(sqlite3_close(db)==SQLITE_OK,"close");
    }
    json_decref(preview);
    json_t *report=finish_trace(times);
    json_object_set_new(report,"encode",sample_times(encoding));
    json_object_set_new(report,"bytes",json_integer((json_int_t)bytes));
    json_object_set_new(report,"added",json_integer(added));
    json_object_set_new(report,"unchanged",json_boolean(unchanged));
    json_object_set_new(report,"allocations",allocation_totals(counts));
    json_object_set_new(report,"sqliteMemory",memory);
    return report;
}

static json_t *manual_input(int count){
    json_t *input=json_loads(
        "{\"batch\":\"\",\"tracking\":\"TEST0001\",\"carrier\":\"ZTO\",\"reference\":\"ref\",\"shop\":\"Test\","
        "\"attach\":\"\",\"load\":1,\"receiptId\":0,\"version\":1,\"status\":\"waiting\","
        "\"date\":\"2026-03-10 12:00:00\",\"items\":[]}",0,NULL);
    json_t *items=json_object_get(input,"items");
    for(int i=0;i<count;i++){
        json_t *row=json_loads("{\"id\":\"\",\"title\":\"Товар\",\"variant\":\"白色\",\"who\":\"Test\","
                              "\"qty\":2,\"unit\":501,\"cost\":null,\"grams\":null,\"photo\":\"\",\"product\":\"\"}",0,NULL);
        check(!json_array_append_new(items,row),"manual item");
    }
    return input;
}

static void existing_manual(sqlite3 *db,json_t *input){
    json_t *initial=NULL;
    check(save_manual(db,input,&initial)==200,"create manual entry");
    json_object_set(input,"batch",json_object_get(initial,"batch"));
    json_object_set(input,"version",json_object_get(initial,"version"));
    json_decref(initial);
    json_t *items=json_object_get(input,"items");
    sqlite3_stmt *st=NULL;
    check(sqlite3_prepare_v2(db,"SELECT order_id FROM manual_items JOIN orders ON id=order_id ORDER BY position",
                             -1,&st,NULL)==SQLITE_OK,"manual IDs");
    for(size_t i=0;i<json_array_size(items);i++){
        check(sqlite3_step(st)==SQLITE_ROW,"existing manual item");
        json_t *item=json_array_get(items,i);
        json_object_set_new(item,"id",json_string((const char *)sqlite3_column_text(st,0)));
        json_object_set_new(item,"title",json_string("Обновлённый товар"));
        json_object_set_new(item,"who",json_string("Existing"));
    }
    check(sqlite3_step(st)==SQLITE_DONE,"manual item count");
    sqlite3_finalize(st);
}

static json_t *measure_manual(int count,int items,bool edit){
    double times[runs];
    Allocations counts={0};
    json_t *memory=NULL;
    for(int i=-1;i<=runs;i++){
        sqlite3 *db=fixture(count,0,0,500);
        check(sqlite3_exec(db,
            "INSERT INTO pdd_refunds SELECT id FROM orders WHERE position%10=0;"
            "INSERT INTO recipients(name) VALUES('Existing');"
            "INSERT INTO bank_operations VALUES(1,'2026-03-10','2026-03-11',-10000,-50000,0,1,1,1)",
            NULL,NULL,NULL)==SQLITE_OK,"manual history");
        json_t *input=manual_input(items),*out=NULL;
        json_object_set_new(input,"payment",json_integer(1));
        json_object_set_new(input,"portion",json_integer(50000));
        if(edit)existing_manual(db,input);
        if(i==runs)start_trace();
        sqlite3_int64 before=i<0?memory_start():0;
        begin_sample(i,&counts);
        int rc;
        double start=now();
        PROFILE_PHASE(save_manual,rc=save_manual(db,input,&out));
        double elapsed=now()-start;
        end_sample();
        if(i<0)memory=memory_end(before);
        if(i>=0&&i<runs)times[i]=elapsed;
        check(rc==200&&json_integer_value(json_object_get(out,"version"))==2+edit&&
              json_object_size(json_object_get(out,"membership"))==(size_t)items,"manual result");
        const char *batch=json_string_value(json_object_get(out,"batch"));
        sqlite3_stmt *st=NULL;
        check(batch&&sqlite3_prepare_v2(db,
            "SELECT count(*),sum(share) FROM manual_items m JOIN orders ON id=m.order_id "
            "JOIN bank_links b ON b.order_id=id AND payment=1 AND share=cost "
            "JOIN load_items i ON i.order_id=id AND i.load_id=1 WHERE m.batch=? AND title=? AND who=?",
            -1,&st,NULL)==SQLITE_OK,"manual verification");
        sqlite3_bind_text(st,1,batch,-1,SQLITE_STATIC);
        sqlite3_bind_text(st,2,edit?"Обновлённый товар":"Товар",-1,SQLITE_STATIC);
        sqlite3_bind_text(st,3,edit?"Existing":"Test",-1,SQLITE_STATIC);
        check(sqlite3_step(st)==SQLITE_ROW&&sqlite3_column_int(st,0)==items&&
              sqlite3_column_int(st,1)==50000,"manual prices and load");
        sqlite3_finalize(st);
        json_decref(input);json_decref(out);
        check(sqlite3_close(db)==SQLITE_OK,"close");
    }
    json_t *report=finish_trace(times);
    json_object_set_new(report,"allocations",allocation_totals(counts));
    json_object_set_new(report,"sqliteMemory",memory);
    return report;
}

static json_t *measure_removal(int count,const char *kind){
    double times[runs];
    bool bank=!strcmp(kind,"bank"),whole=!strcmp(kind,"parcel");
    check(bank||whole||!strcmp(kind,"item"),"expected item, parcel or bank");
    json_t *input=json_pack("{s:s,s:o,s:b,s:i,s:i,s:i}","kind",kind,"id",bank?json_integer(1):json_string("item-1"),
                            "confirm",1,"version",1,"receiptId",1,"count",whole?2:1);
    Allocations counts={0};
    json_t *memory=NULL;
    for(int i=-1;i<=runs;i++){
        sqlite3 *db=fixture(count,0,count,500);
        check(sqlite3_exec(db,
            "UPDATE orders SET tracking='TRACK1' WHERE position=2;"
            "INSERT INTO parcel_arrivals(tracking) SELECT DISTINCT tracking FROM orders ORDER BY position;"
            "INSERT INTO parcel_statuses SELECT tracking,'arrived' FROM parcel_arrivals",
            NULL,NULL,NULL)==SQLITE_OK,"removal history");
        if(i==runs)start_trace();
        sqlite3_int64 before=i<0?memory_start():0;
        begin_sample(i,&counts);
        json_t *out=NULL;
        int rc;
        double start=now();
        PROFILE_PHASE(remove_record,rc=remove_record(db,input,&out));
        double elapsed=now()-start;
        end_sample();
        if(i<0)memory=memory_end(before);
        if(i>=0&&i<runs)times[i]=elapsed;
        check(rc==200&&json_integer_value(json_object_get(out,"version"))==2,"removal revision");
        json_decref(out);
        sqlite3_stmt *st=NULL;
        check(sqlite3_prepare_v2(db,
            "SELECT (SELECT count(*) FROM orders),(SELECT count(*) FROM bank_links),"
            "(SELECT count(*) FROM bank_operations),(SELECT count(*) FROM parcel_arrivals),"
            "(SELECT count(*) FROM parcel_statuses),(SELECT count(*) FROM orders WHERE cost IS NULL)",
            -1,&st,NULL)==SQLITE_OK&&sqlite3_step(st)==SQLITE_ROW,"read removal result");
        check(sqlite3_column_int(st,0)==count-!bank-whole&&sqlite3_column_int(st,1)==count-1-whole&&
              sqlite3_column_int(st,2)==count-bank&&sqlite3_column_int(st,3)==count-1-whole&&
              sqlite3_column_int(st,4)==count-1-whole&&sqlite3_column_int(st,5)==bank,"removed rows");
        sqlite3_finalize(st);
        check(sqlite3_close(db)==SQLITE_OK,"close");
    }
    json_decref(input);
    json_t *report=finish_trace(times);
    json_object_set_new(report,"allocations",allocation_totals(counts));
    json_object_set_new(report,"sqliteMemory",memory);
    return report;
}

// Distinct amounts let each refund match exactly one debit. Leave the
// first skip purchases open for the manual allocation benchmark.
static sqlite3 *credit_fixture(int count,int skip,const char *kind){
    sqlite3 *db=fixture(count,0,count,500);
    char *sql=sqlite3_mprintf(
        "BEGIN;UPDATE orders SET cny=10000+position;"
        "UPDATE bank_operations SET amount=-10000-id;"
        "INSERT INTO bank_operations SELECT position+100000,'2026-04-04','2026-04-04',cny,1800,0,1,1,position "
        "FROM orders WHERE position>%d;COMMIT;",skip);
    check(sql&&sqlite3_exec(db,sql,NULL,NULL,NULL)==SQLITE_OK,"refund history");
    sqlite3_free(sql);
    if(!strcmp(kind,"repeat"))check(sqlite3_exec(db,
        "UPDATE orders SET cny=10000;UPDATE bank_operations SET amount=CASE WHEN amount>0 THEN 10000 ELSE -10000 END",
        NULL,NULL,NULL)==SQLITE_OK,"repeated amounts");
    if(!strcmp(kind,"auto")||!strcmp(kind,"repeat"))check(sqlite3_exec(db,
        "INSERT INTO pdd_refunds SELECT id FROM orders WHERE position+100000 IN (SELECT id FROM bank_operations)",
        NULL,NULL,NULL)==SQLITE_OK,"marketplace evidence");
    else{
        check(sqlite3_exec(db,"INSERT INTO bank_credit_links SELECT 100000+position,id,100,position%3=0 FROM orders",
              NULL,NULL,NULL)==SQLITE_OK,"credit links");
        if(!strcmp(kind,"split"))check(sqlite3_exec(db,
            "INSERT INTO bank_credit_links SELECT 100001+position,id,73,0 FROM orders WHERE position<(SELECT max(position) FROM orders)",
            NULL,NULL,NULL)==SQLITE_OK,"split credits");
    }
    return db;
}

static void check_ledger(sqlite3 *db,int count,const char *kind){
    json_t *state=NULL;
    check(read_state(db,&state,true)==200,"read credit links");
    char *body=encode_state(state);
    json_decref(state);
    json_t *decoded=body?json_loads(body,JSON_REJECT_DUPLICATES,NULL):NULL;
    free(body);
    json_t *ledger=json_object_get(decoded,"ledger"),*links=json_object_get(decoded,"creditLinks");
    bool repeated=!strcmp(kind,"repeat"),inferred=!strcmp(kind,"auto")||repeated;
    check(json_array_size(ledger)==(size_t)count*2&&json_object_size(links)==(size_t)(inferred?0:count),"ledger size");
    for(int j=1;j<=count;j++){
        json_t *row=json_array_get(ledger,(size_t)(count+j-1));
        check(json_integer_value(json_array_get(row,0))==100000+j,"credit id");
        json_t *payment=json_array_get(row,8);
        if(inferred){
            check(repeated&&count>1?json_is_null(payment):json_integer_value(payment)==j,"automatic credit");
            continue;
        }
        char id[32];
        snprintf(id,sizeof id,"item-%d",j);
        json_t *parts=json_object_get(links,id);
        size_t length=!strcmp(kind,"split")&&j<count?2:1;
        check(json_is_null(payment)&&json_array_size(parts)==length,"manual credit");
        for(size_t k=0;k<length;k++){
            json_t *part=json_array_get(parts,k);
            check(json_integer_value(json_object_get(part,"credit"))==100000+j+(int)k&&
                  json_integer_value(json_object_get(part,"share"))==(k?73:100)&&
                  json_object_get(part,"full")==json_boolean(!k&&j%3==0),"credit shares");
        }
    }
    json_decref(decoded);
}

static json_t *measure_refund(int count,int parts){
    sqlite3 *db=credit_fixture(count,parts?parts:1,"auto");
    check(sqlite3_exec(db,
        "INSERT INTO bank_operations VALUES(200001,'2026-04-04','2026-04-04',300000,3000000,0,1,1,1)",
        NULL,NULL,NULL)==SQLITE_OK,"unallocated credit");
    json_t *input=parts?json_pack("{s:i,s:[]}","credit",200001,"items"):
        json_pack("{s:s,s:s,s:i}","order","item-1","status","transit","receiptId",0);
    for(int j=1;j<=parts;j++){
        char id[32];
        snprintf(id,sizeof id,"item-%d",j);
        check(!json_array_append_new(json_object_get(input,"items"),
            json_pack("{s:s,s:i,s:b}","id",id,"share",22,"full",j%2)),"refund share");
    }
    double times[runs];
    Allocations counts={0};
    json_t *memory=NULL;
    for(int i=-1;i<=runs;i++){
        check(sqlite3_exec(db,"DELETE FROM bank_credit_links;DELETE FROM parcel_statuses",NULL,NULL,NULL)==SQLITE_OK,
              "reset refund");
        json_object_set_new(input,"version",json_integer(i+2));
        if(i==runs)start_trace();
        sqlite3_int64 before=i<0?memory_start():0;
        begin_sample(i,&counts);
        json_t *out=NULL;
        int rc;
        double start=now();
        if(parts)PROFILE_PHASE(allocate_refund,rc=allocate_refund(db,input,&out));
        else PROFILE_PHASE(update_parcel,rc=update_parcel(db,input,&out));
        double elapsed=now()-start;
        end_sample();
        if(i<0)memory=memory_end(before);
        if(i>=0&&i<runs)times[i]=elapsed;
        check(rc==200&&json_integer_value(json_object_get(out,"version"))==i+3,"refund revision");
        json_decref(out);
        sqlite3_stmt *st=NULL;
        check(sqlite3_prepare_v2(db,parts?
            "SELECT count(*) FROM bank_credit_links l JOIN orders o ON o.id=l.order_id "
            "WHERE credit=200001 AND share=22 AND full_refund=position%2":
            "SELECT count(*) FROM parcel_statuses WHERE tracking='TRACK1' AND status='transit'",
            -1,&st,NULL)==SQLITE_OK&&sqlite3_step(st)==SQLITE_ROW&&
            sqlite3_column_int(st,0)==(parts?parts:1),"refund or status result");
        sqlite3_finalize(st);
    }
    check(sqlite3_close(db)==SQLITE_OK,"close");
    json_decref(input);
    json_t *report=finish_trace(times);
    json_object_set_new(report,"allocations",allocation_totals(counts));
    json_object_set_new(report,"sqliteMemory",memory);
    return report;
}

static json_t *measure_assignment(int count,int changed){
    sqlite3 *db=fixture(count,0,0,500);
    check(sqlite3_exec(db,"UPDATE loads SET gross=NULL,tare=NULL,charge=NULL",NULL,NULL,NULL)==SQLITE_OK,"open load");
    sqlite3_stmt *refunds=NULL;
    check(sqlite3_prepare_v2(db,"INSERT INTO pdd_refunds SELECT id FROM orders WHERE position>?1 AND position%10=0",
          -1,&refunds,NULL)==SQLITE_OK&&sqlite3_bind_int(refunds,1,changed)==SQLITE_OK&&
          sqlite3_step(refunds)==SQLITE_DONE,"unrelated refunds");
    sqlite3_finalize(refunds);
    json_t *input=json_pack("{s:s,s:i,s:[]}","action","assign","id",1,"orders");
    json_t *ids=json_object_get(input,"orders");
    for(int j=1;j<=changed;j++){
        char id[32];
        snprintf(id,sizeof id,"item-%d",j);
        check(!json_array_append_new(ids,json_string(id)),"assignment ID");
    }
    double times[runs];
    Allocations counts={0};
    json_t *memory=NULL;
    for(int i=-1;i<=runs;i++){
        check(sqlite3_exec(db,"DELETE FROM load_items",NULL,NULL,NULL)==SQLITE_OK,"reset assignment");
        json_object_set_new(input,"version",json_integer(i+2));
        if(i==runs)start_trace();
        sqlite3_int64 before=i<0?memory_start():0;
        begin_sample(i,&counts);
        int rc;
        json_t *out=NULL;
        double start=now();
        PROFILE_PHASE(update_loads,rc=update_loads(db,input,&out));
        double elapsed=now()-start;
        end_sample();
        if(i<0)memory=memory_end(before);
        if(i>=0&&i<runs)times[i]=elapsed;
        json_t *members=json_object_get(out,"membership");
        check(rc==200&&json_object_size(members)==(size_t)changed&&
              json_integer_value(json_object_get(out,"version"))==i+3,"assigned members");
        size_t j;
        json_t *id;
        json_array_foreach(ids,j,id)
            check(json_integer_value(json_object_get(members,json_string_value(id)))==1,"wrong load");
        json_decref(out);
    }
    json_decref(input);
    json_t *report=finish_trace(times);
    json_object_set_new(report,"allocations",allocation_totals(counts));
    json_object_set_new(report,"sqliteMemory",memory);
    check(sqlite3_close(db)==SQLITE_OK,"close");
    return report;
}

static json_t *measure_scan(sqlite3 *db,const char *kind){
    double times[runs];
    bool fresh=!strcmp(kind,"new"),missing=!strcmp(kind,"missing");
    json_t *input=json_pack("{s:s,s:s}","action","arrive","tracking",missing?"UNKNOWN":"TRACK1");
    Allocations counts={0};
    json_t *memory=NULL;
    for(int i=-1;i<=runs;i++){
        // Reset one receipt outside the timed interval. The last new
        // receipt is the starting state for the repeated scan.
        if(fresh)check(sqlite3_exec(db,"DELETE FROM parcel_arrivals WHERE tracking='TRACK1'",
                                    NULL,NULL,NULL)==SQLITE_OK,"reset receipt");
        if(i==runs)start_trace();
        sqlite3_int64 before=i<0?memory_start():0;
        begin_sample(i,&counts);
        int rc;
        json_t *out=NULL;
        double start=now();
        PROFILE_PHASE(scan_arrival,rc=scan_arrival(db,input,&out));
        double elapsed=now()-start;
        end_sample();
        if(i<0)memory=memory_end(before);
        if(i>=0&&i<runs)times[i]=elapsed;
        json_t *result=json_object_get(out,"kind");
        check(rc==200&&json_is_string(result)&&!strcmp(json_string_value(result),kind),"scan result");
        check(missing==!json_object_get(out,"receipt"),"scan receipt");
        json_decref(out);
    }
    json_decref(input);
    json_t *report=finish_trace(times);
    json_object_set_new(report,"kind",json_string(kind));
    json_object_set_new(report,"allocations",allocation_totals(counts));
    json_object_set_new(report,"sqliteMemory",memory);
    return report;
}

static json_t *import_input(int count,bool translate,bool refresh,int tracks){
    json_t *rows=json_array(),*input=json_pack("{s:i,s:o}","version",refresh?2:1,"rows",rows);
    for(int i=1;i<=count;i++){
        char id[32],track[32],sku[24];
        snprintf(id,sizeof id,"260331-%014d",i);
        snprintf(track,sizeof track,"%s%09d",i<=tracks?"NEW":"TRACK",i);
        snprintf(sku,sizeof sku,"%d",i);
        json_t *order=json_pack("{s:s,s:s,s:s,s:s,s:s,s:s,s:s,s:s,s:s,s:i,s:i,s:b,s:s,s:s,s:s}",
            "date","2026-03-31 13:15:12","id",id,"title","Товар","original","商品","sku","Orange",
            "carrier","ZTO","tracking",track,"path","sample/demo.png","who","Test",
            "qty",1,"cny",3990,"paid",1,"stage",i%10?"transit":"refunded","goodsId","1234567","skuId",sku);
        if(translate)json_object_set_new(order,"translation",json_pack("{s:s}","variant","Оранжевый"));
        if(refresh){
            json_object_set_new(order,"action",json_string("update"));
            json_object_set_new(order,"stage",json_string("signed"));
        }
        check(json_array_append_new(rows,order)==0,"import fixture");
    }
    return input;
}

static void check_matching_cache(int prior){
    sqlite3 *db=fixture(0,0,0,500);
    char pragma[64];
    sqlite3_snprintf(sizeof pragma,pragma,"PRAGMA temp.cache_size=%d",prior);
    check(sqlite3_exec(db,pragma,NULL,NULL,NULL)==SQLITE_OK,"custom temp cache");
    check(sqlite3_exec(db,
        "INSERT INTO bank_operations VALUES(1,'2026-03-31','2026-04-02',-3990,-1816,0,1,1,1);"
        "CREATE TRIGGER stop_match BEFORE INSERT ON bank_links BEGIN SELECT raise(ABORT,'match'); END;",
        NULL,NULL,NULL)==SQLITE_OK,"matching rollback fixture");
    json_t *input=import_input(1,false,false,0);
    for(int valid=0;valid<=1;valid++){
        if(valid)check(sqlite3_exec(db,"DROP TRIGGER stop_match",NULL,NULL,NULL)==SQLITE_OK,"retry matching");
        json_t *out=NULL;
        check(import_orders(db,input,&out)==(valid?200:500),"matching result");
        json_decref(out);
        sqlite3_stmt *st=NULL;
        check(sqlite3_prepare_v2(db,"PRAGMA temp.cache_size",-1,&st,NULL)==SQLITE_OK&&
              sqlite3_step(st)==SQLITE_ROW&&sqlite3_column_int(st,0)==prior,"restore temp cache");
        sqlite3_finalize(st);
        check(sqlite3_prepare_v2(db,
            "SELECT count(*) FROM bank_links JOIN orders ON id=order_id WHERE cost=1816",
            -1,&st,NULL)==SQLITE_OK&&sqlite3_step(st)==SQLITE_ROW&&sqlite3_column_int(st,0)==valid,"matching commit");
        sqlite3_finalize(st);
    }
    json_decref(input);
    check(sqlite3_close(db)==SQLITE_OK,"close");
    printf("PASS temporary cache %d restored after aborted and committed payment matching\n",prior);
}

static void check_import_cache(void){
    sqlite3 *db=fixture(0,0,0,500);
    check(sqlite3_exec(db,"PRAGMA main.cache_size=-768",NULL,NULL,NULL)==SQLITE_OK,"custom cache");
    // A compact upload can fail before the number of boxes is known.
    json_t *bad=json_pack("{s:i,s:s,s:[]}","version",1,"rowFormat","market-v1","rows");
    for(int i=0;i<8192;i++)check(!json_array_append(json_object_get(bad,"rows"),json_null()),"bad market batch");
    json_t *reply=NULL;
    check(import_orders(db,bad,&reply)==422&&!reply,"invalid market batch");
    json_decref(bad);
    sqlite3_stmt *cache=NULL;
    check(sqlite3_prepare_v2(db,"PRAGMA main.cache_size",-1,&cache,NULL)==SQLITE_OK&&
          sqlite3_step(cache)==SQLITE_ROW&&sqlite3_column_int(cache,0)==-768,"restore cache after failed expansion");
    sqlite3_finalize(cache);
    json_t *input=import_input(8192,false,false,0);
    json_t *last=json_array_get(json_object_get(input,"rows"),8191);
    for(int valid=0;valid<=1;valid++){
        json_object_set_new(last,"stage",json_string(valid?"transit":"invalid"));
        json_t *out=NULL;
        check(import_orders(db,input,&out)==(valid?200:422),"last group validation");
        json_decref(out);
        sqlite3_stmt *st=NULL;
        check(sqlite3_prepare_v2(db,"SELECT cache_size,(SELECT count(*) FROM orders) FROM pragma_cache_size",
            -1,&st,NULL)==SQLITE_OK&&sqlite3_step(st)==SQLITE_ROW&&
            sqlite3_column_int(st,0)==-768&&sqlite3_column_int(st,1)==valid*8192,"restore import cache and row count");
        sqlite3_finalize(st);
    }
    json_decref(input);
    // Both exits from the compact read must leave the connection's
    // custom page budget intact, including a failed UTF-8 conversion.
    check(sqlite3_exec(db,"UPDATE orders SET position=0 WHERE position=2",NULL,NULL,NULL)==SQLITE_OK,
          "out of order cache fixture");
    for(int valid=1;valid>=0;--valid){
        if(!valid)check(sqlite3_exec(db,"UPDATE orders SET title=CAST(x'FF' AS TEXT) WHERE position=1",
            NULL,NULL,NULL)==SQLITE_OK,"invalid read fixture");
        json_t *out=NULL;
        check(read_state(db,&out,true)==(valid?200:500),"compact cache read");
        json_decref(out);
        sqlite3_stmt *st=NULL;
        check(sqlite3_prepare_v2(db,"PRAGMA main.cache_size",-1,&st,NULL)==SQLITE_OK&&
              sqlite3_step(st)==SQLITE_ROW&&sqlite3_column_int(st,0)==-768,"restore reader cache");
        sqlite3_finalize(st);
    }
    check(sqlite3_close(db)==SQLITE_OK,"close");
    puts("PASS reader and writer caches restored after rollback and commit");
}

static void seed_refresh(sqlite3 *db,json_t *seed,int payments){
    json_t *out=NULL;
    check(import_orders(db,seed,&out)==200,"refresh fixture");
    json_decref(out);
    char *sql=sqlite3_mprintf(
        "BEGIN;UPDATE orders SET cost=1816,currency='BYN' WHERE position<=%d;"
        "INSERT INTO loads(id,name,created) VALUES(1,'Test','2026-04-04 10:00:00');"
        "INSERT INTO load_items SELECT id,1 FROM orders;"
        "INSERT INTO bank_operations SELECT position,'2026-03-31','2026-04-02',-cny,-cost,0,1,1,position FROM orders WHERE cost IS NOT NULL;"
        "INSERT INTO bank_links SELECT id,position,'repeat',cost FROM orders WHERE cost IS NOT NULL;COMMIT;",payments);
    check(sql&&sqlite3_exec(db,sql,NULL,NULL,NULL)==SQLITE_OK,"refresh history");
    sqlite3_free(sql);
}

static void identify_market(json_t *row,int i){
    const char *shops[]={"1688","taobao","dewu"},*prefixes[]={"a8-","tb-","dw-"};
    const char *shop=shops[i%3],*account=i%2?"first":"second";
    char line[16],key[96],id[36];
    snprintf(line,sizeof line,"%d",i);
    snprintf(key,sizeof key,"%s/%s/%s/%s",shop,account,line,line);
    unsigned char digest[crypto_hash_sha256_BYTES];
    crypto_hash_sha256(digest,(const unsigned char *)key,strlen(key));
    memcpy(id,prefixes[i%3],3);
    sodium_bin2hex(id+3,33,digest,16);
    json_object_set_new(row,"id",json_string(id));
    json_object_set_new(row,"market",json_string(shop));
    json_object_set_new(row,"orderId",json_string(line));
    json_object_set_new(row,"lineId",json_string(line));
    json_object_set_new(row,"account",json_string(account));
    json_object_set_new(row,"path",json_string(""));
}

// Rotate three shops, two accounts and an explicit two-box split on every
// fourth line. Match the extension's canonical string IDs before timing.
static json_t *market_input(int count,bool replay,bool shared){
    json_t *input=import_input(count,false,false,0);
    if(replay)json_object_set_new(input,"version",json_integer(2));
    for(int i=1;i<=count;i++){
        json_t *row=json_array_get(json_object_get(input,"rows"),(size_t)i-1);
        identify_market(row,i);
        // Offsetting by six keeps the same marketplace and account.
        int label=shared&&(i-1)%12>=6?i-6:i;
        if(label!=i){
            char track[32];
            snprintf(track,sizeof track,"TRACK%09d",label);
            json_object_set_new(row,"tracking",json_string(track));
        }
        if(i%4==0){
            char track[32];
            snprintf(track,sizeof track,"TRACK%09dB",label);
            json_object_set_new(row,"qty",json_integer(3));
            json_object_set_new(row,"cny",json_integer(3991));
            json_object_set_new(row,"parcels",json_pack("[{s:O,s:s,s:i},{s:s,s:s,s:i}]",
                "tracking",json_object_get(row,"tracking"),"carrier","ZTO","qty",1,
                "tracking",track,"carrier","ZTO","qty",2));
        }
    }
    return input;
}

static void update_market(json_t *input){
    size_t index;json_t *row;
    json_array_foreach(json_object_get(input,"rows"),index,row){
        json_object_set_new(row,"action",json_string("update"));
        json_object_set_new(row,"stage",json_string("signed"));
        // A list-page refresh can omit the details of an existing split.
        if(json_object_get(row,"parcels")){
            json_object_del(row,"parcels");
            json_object_set_new(row,"tracking",json_string(""));
        }
    }
}

// Convert only the input under test. The seed can share the original
// object rows with a replay, so replace the entire array.
static void pack_market(json_t *input){
    json_t *packed=json_array(),*row;
    size_t i;
    json_array_foreach(json_object_get(input,"rows"),i,row){
        json_t *values=json_array();
        for(int j=0;j<shop_columns;j++){
            json_t *value=order_field(row,j);
            check(!json_array_append(values,value?value:json_null()),"compact market field");
        }
        check(!json_array_append_new(packed,values),"compact market row");
    }
    check(!json_object_set_new(input,"rows",packed)&&
          !json_object_set_new(input,"rowFormat",json_string("market-v1")),"compact market request");
}

// Scatter existing IDs evenly through the incoming list. Keep their titles
// distinct and leave their metadata empty to detect any unintended edits.
static void seed_overlap(sqlite3 *db,int count,int existing){
    sqlite3_stmt *st=NULL;
    check(sqlite3_prepare_v2(db,
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<?1)"
        " INSERT INTO orders(id,ordered_at,title,variant,original,sku,qty,cny,carrier,tracking,image_path)"
        " SELECT printf('260331-%014d',i),'2026-03-31 13:15:12','Earlier','','','',1,99,'','','old.jpg'"
        " FROM n WHERE i*?2/?1>(i-1)*?2/?1 ORDER BY i",-1,&st,NULL)==SQLITE_OK&&
        sqlite3_bind_int(st,1,count)==SQLITE_OK&&sqlite3_bind_int(st,2,existing)==SQLITE_OK&&
        sqlite3_step(st)==SQLITE_DONE&&sqlite3_changes(db)==existing,"prior purchases");
    sqlite3_finalize(st);
}

typedef enum {
    NewOrders,Overlapping,Translated,WaitingDebits,StatusChange,TrackChange,MixedTrack,TrackOnly,Unchanged,MissingDetails,
    Pending,Unrelated,OtherShop,OtherAmount,Market,MarketReplay,MarketUpdate,MarketShared,PriceChange,ProductChange,Forced
} ImportMode;
static json_t *measure_import(int count,ImportMode mode,int existing,bool compact){
    bool shared=mode==MarketShared;
    bool market=mode==Market||mode==MarketReplay||mode==MarketUpdate||shared;
    bool replay=mode==MarketReplay,update=mode==MarketUpdate;
    bool overlap=mode==Overlapping;
    bool mixed=mode==MixedTrack,translate=mode==Translated;
    bool price=mode==PriceChange||mode==ProductChange;
    bool same_stage=mode==Unchanged||mode==TrackOnly||price||mode==Forced;
    int tracks=mode==TrackOnly?count:(mode==TrackChange||mixed);
    bool unused=mode==Unrelated||mode==OtherShop||mode==OtherAmount,pending=mode==Pending||unused;
    bool refresh=existing&&!overlap;
    json_t *input=market?market_input(count,replay||update,shared):import_input(count,translate,refresh,tracks);
    json_t *seed=refresh?import_input(existing,false,false,0):NULL;
    if(same_stage){
        size_t index;json_t *row;
        json_array_foreach(json_object_get(input,"rows"),index,row){
            json_object_set_new(row,"stage",json_string((index+1)%10?"transit":""));
            if(price)json_object_set_new(row,"cny",json_integer(4050));
            if(mode==ProductChange)json_object_set_new(row,"original",json_string("New product"));
            if(mode==Forced)json_object_set_new(row,"action",json_string("force"));
        }
    }
    if(mode==MissingDetails){
        json_t *rows=json_object_get(seed,"rows");
        for(int i=0;i<count;i++){
            json_t *row=json_array_get(rows,(size_t)i);
            json_object_del(row,"stage");
            json_object_del(row,"goodsId");
            json_object_del(row,"skuId");
        }
    }
    if(mixed){
        // A PDD tracking correction alongside purchases from three other shops.
        json_t *rows=json_object_get(seed,"rows");
        for(int i=count;i<existing;i++)identify_market(json_array_get(rows,(size_t)i),i+1);
    }
    if(replay)seed=json_pack("{s:i,s:O}","version",1,"rows",json_object_get(input,"rows"));
    if(update){
        seed=market_input(count,false,false);
        update_market(input);
    }
    if(compact)pack_market(input);
    double times[runs];
    Allocations allocations={0};
    json_t *report=NULL,*memory=NULL;
    for(int i=-1;i<=runs;i++){
        sqlite3 *db=fixture(0,0,0,500);
        json_t *out=NULL;
        if(overlap)seed_overlap(db,count,existing);
        else if(replay||update){
            check(import_orders(db,seed,&out)==200,"market seed");
            json_decref(out);
        }else if(seed){
            seed_refresh(db,seed,existing-pending);
            if(mixed)check(sqlite3_exec(db,
                "INSERT INTO loads(id,name) VALUES(2,'Second');"
                "INSERT INTO parcel_statuses VALUES('TRACK000000001','arrived');"
                "INSERT INTO parcel_arrivals(id,tracking) VALUES(1,'TRACK000000001');"
                "UPDATE load_items SET load_id=2 WHERE order_id IN (SELECT id FROM orders WHERE position%2=0);",
                NULL,NULL,NULL)==SQLITE_OK,"two load history");
            if(unused){
                char *sql=sqlite3_mprintf(
                    "INSERT INTO bank_operations(day,posted,amount,byn,fee,retail,source,copy)"
                    " VALUES('%s','2026-04-02',%d,-1816,0,1,%d,1)",
                    mode==Unrelated?"2026-03-26":"2026-03-31",mode==OtherAmount?-3991:-3990,mode==OtherShop?2:1);
                check(sql&&sqlite3_exec(db,sql,NULL,NULL,NULL)==SQLITE_OK,"unrelated debit");
                sqlite3_free(sql);
            }
        }else if(mode==WaitingDebits){
            char *sql=sqlite3_mprintf("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<%d)"
                " INSERT INTO bank_operations SELECT i,'2026-03-31','2026-04-02',-3990,-1816,0,1,1,i FROM n",count);
            check(sql&&sqlite3_exec(db,sql,NULL,NULL,NULL)==SQLITE_OK,"waiting debits");
            sqlite3_free(sql);
        }
        if(i==runs)start_trace();
        sqlite3_int64 before=i<0?memory_start():0;
        begin_sample(i,&allocations);
        double start=now();
        int rc;
        PROFILE_PHASE(import_orders,rc=import_orders(db,input,&out));
        double elapsed=now()-start;
        end_sample();
        if(i<0)memory=memory_end(before);
        const char *key=replay||mode==Unchanged?"skipped":refresh||update?"updated":"added";
        int expected=count+(market&&!replay?count/4:0)-(overlap?existing:0);
        check(rc==200&&json_integer_value(json_object_get(out,key))==expected,"import_orders");
        if(overlap)check(json_integer_value(json_object_get(out,"skipped"))==existing,"skipped existing orders");
        if(i>=0&&i<runs)times[i]=elapsed;
        if(i==runs){
            report=finish_trace(times);
            json_object_set_new(report,"storage",storage_profile(db));
            json_object_set_new(report,"sqliteMemory",memory);
            json_object_set_new(report,"allocations",allocation_totals(allocations));
            json_object_set(report,"result",out);
        }
        json_decref(out);
        sqlite3_stmt *verify=NULL;
        if(market){
            check(sqlite3_prepare_v2(db,
                "SELECT count(*),sum(a.part=2),sum(o.cny),sum(o.qty),(SELECT version FROM shipment),sum(d.stage='signed'),"
                "count(DISTINCT o.tracking) "
                "FROM orders o JOIN market_allocations a ON a.order_id=o.id JOIN market_lines m ON m.id=a.line "
                "JOIN pdd_details d ON d.order_id=o.id "
                "WHERE m.line_id=m.external_id AND m.account=CASE m.line_id%2 WHEN 0 THEN 'second' ELSE 'first' END "
                "AND m.market=CASE m.line_id%3 WHEN 0 THEN '1688' WHEN 1 THEN 'taobao' ELSE 'dewu' END "
                "AND o.tracking=printf('TRACK%09d%s',m.line_id-CASE WHEN ?1 AND (m.line_id-1)%12>=6 THEN 6 ELSE 0 END,"
                "CASE a.part WHEN 1 THEN '' ELSE 'B' END) "
                "AND o.cny=CASE WHEN a.part=2 THEN 2661 WHEN m.line_id%4=0 THEN 1330 ELSE 3990 END",
                -1,&verify,NULL)==SQLITE_OK&&sqlite3_bind_int(verify,1,shared)==SQLITE_OK&&sqlite3_step(verify)==SQLITE_ROW&&
                sqlite3_column_int(verify,0)==count+count/4&&sqlite3_column_int(verify,1)==count/4&&
                sqlite3_column_int(verify,2)==3990*count+count/4&&sqlite3_column_int(verify,3)==count+2*(count/4)&&
                sqlite3_column_int(verify,4)==(update?3:2)&&sqlite3_column_int(verify,5)==(update?count+count/4:0),
                "market splits and identifiers");
            if(i==runs)json_object_set_new(report,"tracks",json_integer(sqlite3_column_int(verify,6)));
        }else if(overlap){
            check(sqlite3_prepare_v2(db,
                "WITH numbered AS (SELECT *,cast(substr(id,8) AS INTEGER) AS i FROM orders),"
                " items AS (SELECT *,i*?2/?1 AS prior,(i-1)*?2/?1 AS preceding FROM numbered)"
                " SELECT count(*),sum(prior>preceding),(SELECT version FROM shipment) FROM items o"
                " LEFT JOIN pdd_details d ON d.order_id=o.id LEFT JOIN pdd_refunds f ON f.order_id=o.id"
                " WHERE CASE WHEN prior>preceding THEN position=prior AND title='Earlier' AND cny=99"
                " AND d.order_id IS NULL AND f.order_id IS NULL"
                " ELSE position=?2+i-prior AND title='Товар' AND cny=3990 AND cast(sku_id AS INTEGER)=i"
                " AND stage=CASE WHEN i%10=0 THEN '' ELSE 'transit' END AND (f.order_id IS NOT NULL)=(i%10=0) END",
                -1,&verify,NULL)==SQLITE_OK&&sqlite3_bind_int(verify,1,count)==SQLITE_OK&&
                sqlite3_bind_int(verify,2,existing)==SQLITE_OK&&sqlite3_step(verify)==SQLITE_ROW&&
                sqlite3_column_int(verify,0)==count&&sqlite3_column_int(verify,1)==existing&&
                sqlite3_column_int(verify,2)==1+(count>existing),"order, metadata and old purchases after overlap");
            if(i==runs)json_object_set_new(report,"preserved",json_integer(sqlite3_column_int(verify,1)));
        }else if(refresh){
            check(sqlite3_prepare_v2(db,
                "SELECT count(*),sum(stage='signed'),sum(o.tracking LIKE 'NEW%'),(SELECT version FROM shipment),sum(cost IS NULL),"
                "(SELECT count(*) FROM bank_operations WHERE id NOT IN (SELECT payment FROM bank_links)),"
                "(SELECT count(*) FROM market_allocations),count(DISTINCT i.load_id),"
                "(SELECT count(*) FROM parcel_statuses JOIN parcel_arrivals USING(tracking)"
                " WHERE tracking='NEW000000001' AND status='arrived' AND id=1),sum(o.cny=4050),"
                "sum(original='New product' AND title='Товар') "
                "FROM orders o JOIN pdd_details d ON d.order_id=o.id LEFT JOIN bank_links l ON l.order_id=o.id "
                "JOIN load_items i ON i.order_id=o.id WHERE cost IS l.share AND i.load_id=1+(?1 AND o.position%2=0)",
                -1,&verify,NULL)==SQLITE_OK&&sqlite3_bind_int(verify,1,mixed)==SQLITE_OK&&
                sqlite3_step(verify)==SQLITE_ROW&&
                sqlite3_column_int(verify,0)==existing&&sqlite3_column_int(verify,1)==(same_stage?0:count)&&
                sqlite3_column_int(verify,2)==tracks&&sqlite3_column_int(verify,3)==(mode==Unchanged?2:3)&&
                sqlite3_column_int(verify,4)==pending&&sqlite3_column_int(verify,5)==unused&&
                sqlite3_column_int(verify,6)==(mixed?existing-count:0)&&
                sqlite3_column_int(verify,7)==(mixed?2:1)&&sqlite3_column_int(verify,8)==mixed&&
                sqlite3_column_int(verify,9)==(price?count:0)&&
                sqlite3_column_int(verify,10)==(mode==ProductChange?count:0),"stored refresh");
            if(i==runs){
                json_object_set_new(report,"trackingChanges",json_integer(sqlite3_column_int(verify,2)));
                json_object_set_new(report,"priceChanges",json_integer(sqlite3_column_int(verify,9)));
                json_object_set_new(report,"marketOrders",json_integer(sqlite3_column_int(verify,6)));
                json_object_set_new(report,"loads",json_integer(sqlite3_column_int(verify,7)));
                json_object_set_new(report,"movedReceipt",json_integer(sqlite3_column_int(verify,8)));
                json_object_set_new(report,"unpriced",json_integer(sqlite3_column_int(verify,4)));
                json_object_set_new(report,"unused",json_integer(sqlite3_column_int(verify,5)));
            }
        }else check(sqlite3_prepare_v2(db,
            "SELECT count(*),sum(f.order_id IS NOT NULL),sum(variant='Оранжевый') "
            "FROM orders o JOIN pdd_details d ON d.order_id=o.id LEFT JOIN pdd_refunds f ON f.order_id=o.id "
            "WHERE cast(sku_id AS INTEGER)=o.position AND stage=CASE WHEN position%10=0 THEN '' ELSE 'transit' END",
            -1,&verify,NULL)==SQLITE_OK&&sqlite3_step(verify)==SQLITE_ROW&&
            sqlite3_column_int(verify,0)==count&&sqlite3_column_int(verify,1)==count/10&&
            sqlite3_column_int(verify,2)==(translate?count:0),"stored order details");
        sqlite3_finalize(verify);
        if(mode==WaitingDebits){
            check(sqlite3_prepare_v2(db,
                "SELECT count(*) FROM orders o JOIN bank_links l ON l.order_id=o.id "
                "WHERE l.payment=o.position AND o.cost=1816 AND l.share=o.cost AND o.currency='BYN'",
                -1,&verify,NULL)==SQLITE_OK&&sqlite3_step(verify)==SQLITE_ROW&&
                sqlite3_column_int(verify,0)==count,"matched existing debits");
            if(i==runs)json_object_set_new(report,"priced",json_integer(sqlite3_column_int(verify,0)));
            sqlite3_finalize(verify);
        }
        check(sqlite3_close(db)==SQLITE_OK,"close");
    }
    json_decref(input);json_decref(seed);
    return report;
}

static void check_statement_memory(bool shops){
    json_t *row=json_pack("{s:s,s:s,s:i,s:i,s:i,s:b,s:b}","date","2026-03-31","posted","2026-04-02",
                         "cny",-3990,"byn",-1816,"fee",0,"retail",1,"pdd",!shops);
    if(shops)json_object_set_new(row,"market",json_string("taobao"));
    json_t *preview=json_pack("{s:[O,o],s:i}","rows",row,row,"skipped",0);
    size_t i=0;
    do{
        StatementRows batch;
        remaining=++i;
        json_set_alloc_funcs(fail_once,free);
        int rc=encode_rows(preview,"1",&batch);
        json_set_alloc_funcs(count_malloc,free);
        if(rc==200){
            check(batch.data&&batch.bytes&&batch.count==2,"complete payment batch");
            check(batch.shops==shops,"legacy eligibility");
            free(batch.data);
        }else check(rc==500&&!batch.data&&!batch.shops&&!batch.count&&!batch.bytes,"partial payment batch");
    }while(!remaining);
    remaining=0;
    json_decref(preview);
    printf("PASS %zu payment buffer allocation failures (shops=%d)\n",i-1,shops);
}

static void check_market_memory(bool compact,bool update){
    sqlite3 *db=fixture(0,0,0,500);
    json_t *input=market_input(4,false,false),*expected=json_array();
    if(update){
        json_t *ack=NULL;
        check(import_orders(db,input,&ack)==200,"seed split fixture");
        json_decref(ack);
        update_market(input);
    }
    if(compact)pack_market(input);
    json_t *rows=json_object_get(input,"rows");
    size_t boxes;
    check(market_batch(db,rows,expected,compact,&boxes)==200&&json_array_size(expected)==5&&boxes==5,"split fixture");
    if(update){
        // The last update omits shipping details but expands to two boxes.
        json_t *pair=json_pack("[O]",json_array_get(rows,3)),*almost=json_array();
        for(int j=0;j<99998;j++)check(!json_array_append(almost,json_null()),"box budget fixture");
        check(market_batch(db,pair,almost,compact,&boxes)==200&&json_array_size(almost)==100000,
              "stored split at box limit");
        json_array_remove(almost,99999);
        check(market_batch(db,pair,almost,compact,&boxes)==422&&json_array_size(almost)==99999,
              "stored split above box limit");
        json_decref(almost);json_decref(pair);
    }
    size_t i=0;
    do{
        remaining=++i;
        json_t *batch=json_array();
        json_set_alloc_funcs(fail_once,free);
        int rc=market_batch(db,rows,batch,compact,&boxes);
        json_set_alloc_funcs(count_malloc,free);
        check(rc==500||(rc==200&&boxes==5&&json_equal(batch,expected)),"partial market rows");
        json_decref(batch);
    }while(!remaining);
    remaining=0;
    json_decref(input);json_decref(expected);
    check(sqlite3_close(db)==SQLITE_OK,"close");
    printf("PASS %zu market allocation failures (compact=%d, update=%d)\n",i-1,compact,update);
}

int main(int argc,char **argv){
#ifdef CARGO_CALLGRIND
    selected_phase=getenv("CARGO_PROFILE_PHASE");
    check(selected_phase&&*selected_phase&&RUNNING_ON_VALGRIND,"use tests/profile_instructions.py");
#endif
    check(sqlite3_config(SQLITE_CONFIG_MEMSTATUS,1)==SQLITE_OK,"enable SQLite memory accounting");
    json_set_alloc_funcs(count_malloc,free);
    if(argc==2&&!strcmp(argv[1],"--check-statement-memory")){
        check_statement_memory(false);
        check_statement_memory(true);
        return 0;
    }
    if(argc==2&&!strcmp(argv[1],"--check-state-memory")){
        check_table_text();
        check_import_cache();
        check_matching_cache(0);
        check_matching_cache(-768);
        check_matching_cache(500);
        check_matching_cache(-32768);
        check_edit_memory(update_state,"weight edit",json_loads(
            "{\"version\":1,\"deliveryLoad\":1,\"changes\":{\"item-2\":{\"who\":\"Test\",\"grams\":125}}}",0,NULL));
        check_edit_memory(update_loads,"assignment",json_loads(
            "{\"version\":1,\"action\":\"assign\",\"id\":0,\"orders\":[\"item-1\"]}",0,NULL));
        check_edit_memory(remove_record,"removal",json_loads(
            "{\"version\":1,\"kind\":\"item\",\"id\":\"item-1\",\"count\":1,\"receiptId\":0,\"confirm\":true}",0,NULL));
        json_t *manual=manual_input(1);
        json_object_set_new(manual,"batch",json_string("mp-12345678901234567890123456789012"));
        json_object_set_new(json_array_get(json_object_get(manual,"items"),0),"id",json_string("item-1"));
        check_edit_memory(save_manual,"manual edit",manual);
        check_edit_memory(update_person,"recipient payment",payment_input());
        check_edit_memory(allocate_refund,"refund",json_loads(
            "{\"version\":1,\"credit\":11,\"items\":[{\"id\":\"item-1\",\"share\":200,\"full\":false}]}",0,NULL));
        check_edit_memory(save_translation,"translation",json_loads(
            "{\"version\":1,\"id\":\"item-1\",\"title\":\"Обновление\",\"variant\":\"Test\",\"manual\":true}",0,NULL));
        check_edit_memory(update_parcel,"parcel status",json_loads(
            "{\"version\":1,\"order\":\"item-1\",\"status\":\"transit\",\"receiptId\":0}",0,NULL));
        check_snapshot_memory(FullState);
        check_snapshot_memory(CompactState);
        check_snapshot_memory(RecipientReport);
        check_encoded_memory(FullState);
        check_encoded_memory(CompactState);
        check_encoded_memory(RecipientReport);
        return 0;
    }
    if(argc==2&&!strcmp(argv[1],"--check-market-memory")){
        check_market_memory(false,false);
        check_market_memory(true,false);
        check_market_memory(false,true);
        check_market_memory(true,true);
        return 0;
    }
    if(argc==2&&!strcmp(argv[1],"--check-sync-memory")){
        check_sync_strings();
        check_sync_quotes();
        sqlite3 *db=mixed_sync(14);
        // A later box cannot move the first box to a different day.
        check(sqlite3_exec(db,"UPDATE orders SET ordered_at='2025-01-03 14:15:00' WHERE position=13",
                           NULL,NULL,NULL)==SQLITE_OK,"move second box");
        check(sqlite3_exec(db,"UPDATE orders SET ordered_at='02\"\n商品' WHERE position=6",
                           NULL,NULL,NULL)==SQLITE_OK,"legacy date with escapes");
        check_sync_memory(db,16);
        check_sync_memory(mixed_sync(257),283);
        check_sync_memory(fixture(12,0,0,500),12);
        check_sync_memory(fixture(0,0,0,500),0);
        return 0;
    }
    if(argc>1&&!strcmp(argv[1],"--statement")){
        bool legacy=argc==4&&!strcmp(argv[3],"--legacy");
        int count=argc==3||legacy?atoi(argv[2]):0;
        check(count>0&&count<=10000,"expected --statement payments [--legacy]");
        json_t *result=json_pack("{s:s,s:i,s:b}","sqlite",sqlite3_libversion(),"payments",count,"legacy",legacy);
        json_object_set_new(result,"import",measure_statement(count,legacy,false));
        json_object_set_new(result,"replay",measure_statement(count,legacy,true));
        json_dumpf(result,stdout,JSON_INDENT(2));
        putchar('\n');
        json_decref(result);
        return 0;
    }
    if(argc>1&&!strcmp(argv[1],"--sync")){
        bool mixed=argc==4&&!strcmp(argv[3],"--mixed");
        int size=argc==3||mixed?atoi(argv[2]):0;
        check(size>0&&size<=9999999,"expected --sync orders [--mixed]");
        sqlite3 *database=mixed?mixed_sync(size):fixture(size,0,0,500);
        json_t *result=json_pack("{s:s,s:i,s:b,s:o}","sqlite",sqlite3_libversion(),"orders",size,"mixed",mixed,
                                 "sync",measure(database,mixed?MixedSync:Sync,size,0,500,NULL));
        json_dumpf(result,stdout,JSON_INDENT(2));
        putchar('\n');
        json_decref(result);
        check(sqlite3_close(database)==SQLITE_OK,"close");
        return 0;
    }
    if(argc>1&&!strcmp(argv[1],"--payments")){
        check(argc==3,"expected --payments history");
        int history=atoi(argv[2]);
        check(history>=0&&history<=100000,"payment history size");
        sqlite3 *db=fixture(history?history:1,0,0,500);
        if(history)check(sqlite3_exec(db,
            "INSERT INTO recipient_payments(name,day,amount,note)"
            " SELECT 'Test',printf('2026-03-%02d',position%19+1),CASE WHEN position%2=1 THEN 7 ELSE -5 END,'Платёж'"
            " FROM orders ORDER BY position",NULL,NULL,NULL)==SQLITE_OK,"payment fixture");
        json_t *result=json_pack("{s:s,s:i,s:o}","sqlite",sqlite3_libversion(),"history",history,
                                  "payment",measure(db,Payment,history,0,0,NULL));
        json_dumpf(result,stdout,JSON_INDENT(2));
        putchar('\n');
        json_decref(result);
        check(sqlite3_close(db)==SQLITE_OK,"close");
        return 0;
    }
    if(argc>1&&!strcmp(argv[1],"--manual")){
        bool edit=argc==5&&!strcmp(argv[4],"--edit");
        check(argc==4||edit,"expected --manual orders items [--edit]");
        int size=atoi(argv[2]),items=atoi(argv[3]);
        check(size>=0&&size<=100000&&items>=1&&items<=500,"manual sizes");
        json_t *result=json_pack("{s:s,s:i,s:i,s:b,s:o}","sqlite",sqlite3_libversion(),"orders",size,"items",items,
                                  "edit",edit,"manual",measure_manual(size,items,edit));
        json_dumpf(result,stdout,JSON_INDENT(2));
        putchar('\n');
        json_decref(result);
        return 0;
    }
    if(argc>1&&!strcmp(argv[1],"--remove")){
        check(argc==4,"expected --remove orders item|parcel|bank");
        int size=atoi(argv[2]);
        check(size>=2&&size<=100000,"removal size");
        json_t *result=json_pack("{s:s,s:i,s:s,s:o}","sqlite",sqlite3_libversion(),"orders",size,"kind",argv[3],
                                  "remove",measure_removal(size,argv[3]));
        json_dumpf(result,stdout,JSON_INDENT(2));
        putchar('\n');
        json_decref(result);
        return 0;
    }
    if(argc>1&&!strcmp(argv[1],"--ledger")){
        check(argc==4,"expected --ledger orders auto|repeat|manual|split");
        int count=atoi(argv[2]);
        const char *kind=argv[3];
        check(count>=1&&count<=100000&&(!strcmp(kind,"auto")||!strcmp(kind,"repeat")||!strcmp(kind,"manual")||!strcmp(kind,"split")),
              "credit history");
        sqlite3 *db=credit_fixture(count,0,kind);
        check_ledger(db,count,kind);
        json_t *reference=json_object();
        json_t *result=json_pack("{s:s,s:i,s:s,s:o}","sqlite",sqlite3_libversion(),"orders",count,
                                  "kind",kind,"read",measure(db,ReadRows,count,0,500,reference));
        json_dumpf(result,stdout,JSON_INDENT(2));
        putchar('\n');
        json_decref(result);json_decref(reference);
        check(sqlite3_close(db)==SQLITE_OK,"close");
        return 0;
    }
    if(argc>1&&!strcmp(argv[1],"--refund")){
        check(argc==4,"expected --refund orders parts");
        int count=atoi(argv[2]),parts=atoi(argv[3]);
        check(count>=1&&count<=100000&&parts>=0&&parts<=count,"refund sizes");
        json_t *result=json_pack("{s:s,s:i,s:i,s:o}","sqlite",sqlite3_libversion(),"orders",count,
                                  "parts",parts,parts?"refund":"parcel",measure_refund(count,parts));
        json_dumpf(result,stdout,JSON_INDENT(2));
        putchar('\n');
        json_decref(result);
        return 0;
    }
    if(argc>1&&!strcmp(argv[1],"--assign")){
        check(argc==4,"expected --assign orders changed");
        int size=atoi(argv[2]),changed=atoi(argv[3]);
        check(size>0&&size<=100000&&changed>0&&changed<=size,"assignment sizes");
        json_t *result=json_pack("{s:s,s:i,s:i,s:o}","sqlite",sqlite3_libversion(),"orders",size,
                                  "changed",changed,"assign",measure_assignment(size,changed));
        json_dumpf(result,stdout,JSON_INDENT(2));
        putchar('\n');
        json_decref(result);
        return 0;
    }
    if(argc>1&&!strcmp(argv[1],"--report")){
        check(argc==5||argc==6,"expected --report orders owned loaded [charge]");
        int size=atoi(argv[2]),owned=atoi(argv[3]),members=atoi(argv[4]);
        int fee=argc==6?atoi(argv[5]):500;
        check(fee>=0&&fee<=999999999,"delivery charge");
        check(size>0&&owned>=0&&owned<=size&&members>=0&&members<=size&&members<=9999999,"report sizes");
        sqlite3 *database=fixture(size,members,size,fee);
        json_t *link=report_fixture(database,owned);
        json_t *result=json_pack("{s:s,s:i,s:i,s:i,s:i,s:o}","sqlite",sqlite3_libversion(),
            "orders",size,"owned",owned,"loaded",members,"charge",fee,"report",measure(database,Report,owned,members,fee,link));
        json_dumpf(result,stdout,JSON_INDENT(2));
        putchar('\n');
        json_decref(result);json_decref(link);
        check(sqlite3_close(database)==SQLITE_OK,"close");
        return 0;
    }
    if(argc>1&&!strcmp(argv[1],"--refresh")){
        bool same=argc==5&&!strcmp(argv[4],"--unchanged");
        bool missing=argc==5&&!strcmp(argv[4],"--missing-details");
        bool mixed=argc==5&&!strcmp(argv[4],"--mixed-tracking");
        bool only=argc==5&&!strcmp(argv[4],"--tracking-only");
        bool price=argc==5&&!strcmp(argv[4],"--price");
        bool product=argc==5&&!strcmp(argv[4],"--product");
        bool force=argc==5&&!strcmp(argv[4],"--force");
        bool tracking=only||mixed||(argc==5&&!strcmp(argv[4],"--tracking"));
        bool pending=argc==5&&!strcmp(argv[4],"--pending");
        bool unrelated=argc==5&&!strcmp(argv[4],"--unrelated");
        bool other=argc==5&&!strcmp(argv[4],"--other-shop");
        bool amount=argc==5&&!strcmp(argv[4],"--other-amount");
        check(argc==4||tracking||price||product||force||same||missing||pending||unrelated||other||amount,
              "expected --refresh orders changed [--tracking|--mixed-tracking|--tracking-only|--price|--product|--force|--unchanged|--missing-details|"
              "--pending|--unrelated|--other-shop|--other-amount]");
        int size=atoi(argv[2]),changed=atoi(argv[3]);
        check(size>0&&size<=9999999&&changed>0&&changed<=size,"refresh sizes");
        check(!mixed||changed<size,"mixed tracking needs at least one marketplace order");
        ImportMode mode=only?TrackOnly:mixed?MixedTrack:tracking?TrackChange:price?PriceChange:product?ProductChange:force?Forced:
                        same?Unchanged:missing?MissingDetails:
                        pending?Pending:unrelated?Unrelated:other?OtherShop:amount?OtherAmount:StatusChange;
        json_t *result=json_pack("{s:s,s:i,s:i,s:i,s:b,s:o}","sqlite",sqlite3_libversion(),"orders",size,
            "payments",size-pending,"changed",changed,"tracking",tracking,
            "refresh",measure_import(changed,mode,size,false));
        json_dumpf(result,stdout,JSON_INDENT(2));
        putchar('\n');
        json_decref(result);
        return 0;
    }
    if(argc>1&&!strcmp(argv[1],"--varied")){
        static const char seed[]={
#embed "varied.sql" suffix(,)
        0};
        bool shuffled=false,shared=false,sync=false,page_reads=false;
        int size=argc>=3?atoi(argv[2]):0,weighed=0;
        const char *usage="expected --varied orders [--shuffled] [--sync | [--page-reads] [--weighed-load count [--shared]]]";
        check(size>0&&size<=100000,usage);
        int loaded=size-size/5;
        for(int i=3;i<argc;i++){
            if(!strcmp(argv[i],"--shuffled")&&!shuffled)shuffled=true;
            else if(!strcmp(argv[i],"--page-reads")&&!page_reads)page_reads=true;
            else if(!strcmp(argv[i],"--sync")&&!sync)sync=true;
            else if(!strcmp(argv[i],"--shared")&&!shared)shared=true;
            else if(!strcmp(argv[i],"--weighed-load")&&i+1<argc&&!weighed){
                char *end;
                long n=strtol(argv[++i],&end,10);
                check(!*end&&n>0&&n<=loaded,"expected a positive number of assigned purchases");
                weighed=(int)n;
            }else check(false,usage);
        }
        check((!shared||weighed)&&(!sync||(!weighed&&!page_reads)),usage);
        if(page_reads)enable_page_reads();
        sqlite3 *database=seed_read_database(size,seed,shuffled,weighed);
        if(page_reads)size_page_reads(database);
        if(sync){
            json_t *result=json_pack("{s:s,s:i,s:s,s:i,s:i,s:o}","sqlite",sqlite3_libversion(),"orders",size,
                "sequence",shuffled?"shuffled":"ascending","loaded",loaded,"payments",size-1,
                "sync",measure(database,VariedSync,size,loaded,0,NULL));
            json_dumpf(result,stdout,JSON_INDENT(2));
            putchar('\n');
            json_decref(result);
            check(sqlite3_close(database)==SQLITE_OK,"close");
            return 0;
        }
        if(shared)check(sqlite3_exec(database,
            "UPDATE orders SET tracking='YT00000000000001' WHERE id IN (SELECT order_id FROM load_items WHERE load_id=2)",
            NULL,NULL,NULL)==SQLITE_OK,"shared parcel");
        json_t *reference=json_object();
        json_t *result=json_pack("{s:s,s:i,s:s,s:i,s:i,s:o}","sqlite",sqlite3_libversion(),"orders",size,
            "sequence",shuffled?"shuffled":"ascending",
            "loaded",loaded,"payments",size-1,"read",measure(database,VariedRows,size,loaded,0,reference));
        json_t *prices=json_object_get(reference,"delivery"),*estimates=json_object_get(reference,"estimatedGrams");
        check(json_object_size(prices)==(size_t)weighed&&json_object_size(estimates)==(size_t)weighed,"estimated items");
        const char *id;
        json_t *load;
        json_object_foreach(json_object_get(reference,"membership"),id,load){
            if(json_integer_value(load)!=2)continue;
            check(json_integer_value(json_object_get(prices,id))==13&&
                  json_number_value(json_object_get(estimates,id))==100,"estimated delivery");
        }
        json_object_set_new(result,"weighedLoad",json_integer(weighed));
        sqlite3_stmt *parcels=NULL;
        check(sqlite3_prepare_v2(database,
            "SELECT count(DISTINCT parcel) FROM order_parcels WHERE id IN (SELECT order_id FROM load_items WHERE load_id=2)",
            -1,&parcels,NULL)==SQLITE_OK&&sqlite3_step(parcels)==SQLITE_ROW,"estimated parcels");
        json_object_set_new(result,"estimatedParcels",json_integer(sqlite3_column_int(parcels,0)));
        sqlite3_finalize(parcels);
        json_dumpf(result,stdout,JSON_INDENT(2));
        putchar('\n');
        json_decref(result);json_decref(reference);
        check(sqlite3_close(database)==SQLITE_OK,"close");
        return 0;
    }
    if(argc>1&&!strcmp(argv[1],"--catalog")){
        bool rows=argc==4&&!strcmp(argv[3],"--rows");
        int size=argc==3||rows?atoi(argv[2]):0;
        check(size>0&&size<=80000,"expected --catalog lines [--rows]");
        int omitted=size/8,orders=size+size/4-omitted;
        sqlite3 *database=fixture(0,0,0,500);
        json_t *seed=market_input(size,false,false),*response=NULL,*reference=json_object();
        check(import_orders(database,seed,&response)==200,"catalog seed");
        json_decref(seed);json_decref(response);
        check(sqlite3_exec(database,
            "BEGIN;INSERT INTO market_omissions SELECT id,1,1 FROM market_lines WHERE line_id%8=0;"
            "DELETE FROM orders WHERE id IN (SELECT line FROM market_omissions);COMMIT;",
            NULL,NULL,NULL)==SQLITE_OK,"catalog omissions");
        json_t *result=json_pack("{s:s,s:i,s:i,s:i,s:o}","sqlite",sqlite3_libversion(),"lines",size,
            "orders",orders,"omitted",omitted,"read",measure(database,rows?CatalogRows:Catalog,orders,0,500,reference));
        json_dumpf(result,stdout,JSON_INDENT(2));
        putchar('\n');
        json_decref(result);json_decref(reference);
        check(sqlite3_close(database)==SQLITE_OK,"close");
        return 0;
    }
    if(argc>1&&!strcmp(argv[1],"--market")){
        bool compact=argc>=4&&!strcmp(argv[argc-1],"--compact");
        int options=argc-3-compact;
        bool replay=options==1&&!strcmp(argv[3],"--replay");
        bool update=options==1&&!strcmp(argv[3],"--update");
        bool shared=options==1&&!strcmp(argv[3],"--shared");
        int size=!options||replay||update||shared?atoi(argv[2]):0;
        check(size>0&&size<=80000,"expected --market lines [--replay|--update|--shared] [--compact]");
        json_t *result=json_pack("{s:s,s:i,s:i,s:b,s:b,s:b,s:s,s:o}","sqlite",sqlite3_libversion(),"lines",size,
            "orders",size+size/4,"replay",replay,"update",update,"shared",shared,
            "rowFormat",compact?"market-v1":"objects",
            "market",measure_import(size,replay?MarketReplay:update?MarketUpdate:shared?MarketShared:Market,0,compact));
        json_dumpf(result,stdout,JSON_INDENT(2));
        putchar('\n');
        json_decref(result);
        return 0;
    }
    if(argc>1&&!strcmp(argv[1],"--import")){
        int size=argc>2?atoi(argv[2]):2000;
        bool translate=argc==4&&!strcmp(argv[3],"--translate");
        bool payments=argc==4&&!strcmp(argv[3],"--payments");
        bool overlap=argc==5&&!strcmp(argv[3],"--existing")&&*argv[4]&&strspn(argv[4],"0123456789")==strlen(argv[4]);
        long existing=overlap?strtol(argv[4],NULL,10):0;
        check(size>0&&size<=9999999&&(argc<4||translate||payments||(overlap&&existing<=size)),
              "expected --import orders [--translate|--payments|--existing count]");
        ImportMode mode=translate?Translated:payments?WaitingDebits:overlap?Overlapping:NewOrders;
        json_t *result=json_pack("{s:s,s:i,s:b,s:i,s:i,s:o}","sqlite",sqlite3_libversion(),"orders",size,
            "translated",translate,"payments",payments?size:0,"existing",(int)existing,
            "import",measure_import(size,mode,(int)existing,false));
        json_dumpf(result,stdout,JSON_INDENT(2));
        putchar('\n');
        json_decref(result);
        return 0;
    }
    bool arrivals=false,rows=false;
    while(argc>1){
        if(!strcmp(argv[argc-1],"--arrivals"))arrivals=true;
        else if(!strcmp(argv[argc-1],"--rows"))rows=true;
        else break;
        --argc;
    }
    int count=argc>1?atoi(argv[1]):2000,loaded=argc>2?atoi(argv[2]):count/2;
    int payments=argc>3?atoi(argv[3]):0;
    int charge=argc>4?atoi(argv[4]):500;
    check(argc<=5&&count>0&&loaded>=0&&loaded<=count&&loaded<=9999999&&payments>=0&&payments<=count,
          "expected orders loaded payments [charge] [--arrivals] [--rows]");
    check(charge>=0&&charge<=999999999,"delivery charge");
    sqlite3 *db=fixture(count,loaded,payments,charge);
    if(arrivals)check(sqlite3_exec(db,
        "INSERT INTO parcel_arrivals(tracking,stamp) SELECT tracking,'2026-04-04 10:00:00' "
        "FROM orders JOIN load_items ON id=order_id ORDER BY position;"
        "INSERT INTO parcel_statuses SELECT tracking,'arrived' FROM parcel_arrivals WHERE id%2=0;",
        NULL,NULL,NULL)==SQLITE_OK,"arrival history");
    json_t *reference=json_object(),*out=json_pack("{s:s,s:i,s:i,s:i,s:i}",
        "sqlite",sqlite3_libversion(),"orders",count,"loaded",loaded,"payments",payments,"charge",charge);
    json_object_set_new(out,"read",measure(db,rows?ReadRows:Read,count,loaded,charge,reference));
    json_object_set_new(out,"edit",measure(db,Edit,count,loaded,charge,reference));
    json_object_set_new(out,"prices",measure(db,Prices,count,loaded,charge,reference));
    if(arrivals){
        json_t *scans=json_object();
        const char *actions[]={"new","repeat","missing"};
        for(size_t i=0;i<3;i++)json_object_set_new(scans,actions[i],measure_scan(db,actions[i]));
        json_object_set_new(out,"scan",scans);
    }
    json_dumpf(out,stdout,JSON_INDENT(2));
    putchar('\n');
    json_decref(out);json_decref(reference);
    check(sqlite3_close(db)==SQLITE_OK,"close");
}
