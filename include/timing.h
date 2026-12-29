#ifndef CARGO_TIMING_H
#define CARGO_TIMING_H

// Only build/profile-server collects nested synchronous request timings.
#ifdef CARGO_SERVER_TIMING
#include "profile-pages.h"
typedef struct {size_t calls,bytes;} ProfileJson;
extern thread_local ProfileJson profile_json;
extern thread_local size_t profile_workspace;
extern bool profile_call_cpu;
double profile_milliseconds(void);
double profile_thread_ms(void);
typedef struct {double start,ms,cpu;sqlite3_int64 rows;sqlite3_stmt *statement;} ProfileSpan;
ProfileSpan profile_span(double start,double cpu_start);
void profile_phase(const char *name,ProfileSpan span,const char *file,int line,const char *caller,
                   sqlite3 *db,ProfilePages before,ProfileJson json_before);
#ifdef __linux__
#include <sys/resource.h>
void profile_process(const char *name,double start,const char *file,int line,const char *caller,
                     int pid,int exit_code,const struct rusage *usage);
#endif
#define PROFILE_TIMED(name,db,st,operation) do { \
    ProfilePages before_=profile_pages(db); \
    ProfileJson json_before_=profile_json; \
    double phase_start=profile_milliseconds(),cpu_start_=profile_thread_ms(); \
    operation; \
    ProfileSpan measured_=profile_span(phase_start,cpu_start_); \
    measured_.statement=st; \
    profile_phase(#name,measured_,__FILE__,__LINE__,__func__,db,before_,json_before_); \
} while(0)
#define PROFILE_DB_PHASE(name,db,operation) PROFILE_TIMED(name,db,NULL,operation)
#define PROFILE_SQL_STEP(name,db,st,rc) PROFILE_TIMED(name,db,st,rc=sqlite3_step(st))
#define PROFILE_PHASE(name,operation) PROFILE_DB_PHASE(name,NULL,operation)
// A batch can have thousands of calls. Keep one timing per call site,
// including attempts made before a failed transaction is rolled back.
typedef struct {
    double ms,cpu;
    size_t calls;
    const char *file,*caller;
    int line;
    bool measured,cpu_missing;
    unsigned cache_before;
    ProfilePages pages;
    ProfileJson json;
} ProfileCalls;
void profile_add_pages(ProfileCalls *total,sqlite3 *db,ProfilePages before);
void profile_calls(const char *name,const ProfileCalls *total);
// A script can contain many statements. Report contiguous groups marked
// in the embedded SQL, with one timing header per group on this worker.
typedef struct {
    const char *cursor;
    int line;
    char name[48];
    sqlite3_stmt *active;
    ProfilePages before;
    double start,cpu;
    ProfileSpan longest;
    int current_line,longest_line;
    ProfileCalls total;
    sqlite3_int64 counters[4];
} ProfileScript;
void profile_script_begin(ProfileScript *script,sqlite3 *db);
void profile_script_end(ProfileScript *script,sqlite3 *db);
#define PROFILE_SCRIPT_PHASE(name,db,path,sql,operation) do { \
    ProfileScript script_={.cursor=(sql),.line=1,.total={.file=(path),.caller=#name}}; \
    profile_script_begin(&script_,db); \
    PROFILE_DB_PHASE(name,db,operation); \
    profile_script_end(&script_,db); \
} while(0)
#define PROFILE_CALLS(name) ProfileCalls calls_##name={0}
#define PROFILE_ADD_TO(total,operation) do { \
    ProfileCalls *sum_=&(total); \
    ProfileJson json_before_=profile_json; \
    double begin_=profile_milliseconds(); \
    double cpu_begin_=profile_call_cpu?profile_thread_ms():-1; \
    operation; \
    if(profile_call_cpu){ \
        double cpu_end_=profile_thread_ms(); \
        if(cpu_begin_<0||cpu_end_<cpu_begin_)sum_->cpu_missing=true; \
        else sum_->cpu+=cpu_end_-cpu_begin_; \
    } \
    sum_->ms+=profile_milliseconds()-begin_; \
    sum_->json.calls+=profile_json.calls-json_before_.calls; \
    sum_->json.bytes+=profile_json.bytes-json_before_.bytes; \
    sum_->file=__FILE__;sum_->caller=__func__;sum_->line=__LINE__;sum_->calls++; \
} while(0)
#define PROFILE_ADD(name,operation) PROFILE_ADD_TO(calls_##name,operation)
#define PROFILE_DB_ADD_TO(total,db,operation) do { \
    ProfilePages before_=profile_pages(db); \
    PROFILE_ADD_TO(total,operation); \
    profile_add_pages(&(total),db,before_); \
} while(0)
#define PROFILE_DB_ADD(name,db,operation) PROFILE_DB_ADD_TO(calls_##name,db,operation)
#define PROFILE_REPORT(name) profile_calls(#name,&calls_##name)
// Time a streaming SELECT separately from work on its rows. Count page
// accesses once for the cursor. End profiling before finalizing the statement.
// The row loop must not issue other queries.
typedef struct {
    ProfilePages pages;
    double start,cpu,sql;
    ProfileJson json;
    sqlite3_int64 rows;
    const char *selection,*packing;
    int line;
    sqlite3_stmt *statement;
} ProfileCursor;
void profile_cursor_end(ProfileCursor *cursor,sqlite3 *db,const char *file,const char *caller);
static inline int profile_next(ProfileCursor *cursor,sqlite3_stmt *st){
    cursor->statement=st;
    double start=profile_milliseconds();
    int rc=sqlite3_step(st);
    cursor->sql+=profile_milliseconds()-start;
    if(rc==SQLITE_ROW)cursor->rows++;
    return rc;
}
#define PROFILE_CURSOR(cursor,db,select,build) \
    ProfileCursor cursor={profile_pages(db),profile_milliseconds(),profile_thread_ms(),0,profile_json,0,#select,#build,__LINE__,NULL}
#define PROFILE_NEXT(cursor,st) profile_next(&(cursor),st)
#define PROFILE_CURSOR_END(cursor,db) profile_cursor_end(&(cursor),db,__FILE__,__func__)
#elif !defined(PROFILE_PHASE)
#define PROFILE_PHASE(name,operation) operation
#endif
#ifndef PROFILE_CALLS
#define PROFILE_CALLS(name)
#define PROFILE_ADD(name,operation) operation
#define PROFILE_DB_ADD(name,db,operation) operation
#define PROFILE_DB_ADD_TO(total,db,operation) operation
#define PROFILE_REPORT(name)
#endif
#ifndef PROFILE_CURSOR
#define PROFILE_CURSOR(cursor,db,select,build)
#define PROFILE_NEXT(cursor,st) sqlite3_step(st)
#define PROFILE_CURSOR_END(cursor,db)
#endif
#ifndef PROFILE_DB_PHASE
#define PROFILE_DB_PHASE(name,db,operation) PROFILE_PHASE(name,operation)
#endif
#ifndef PROFILE_SQL_STEP
#define PROFILE_SQL_STEP(name,db,st,rc) PROFILE_DB_PHASE(name,db,rc=sqlite3_step(st))
#endif
#ifndef PROFILE_SCRIPT_PHASE
#define PROFILE_SCRIPT_PHASE(name,db,path,sql,operation) PROFILE_DB_PHASE(name,db,operation)
#endif

#endif
