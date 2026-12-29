#ifndef CARGO_PROFILE_PAGES_H
#define CARGO_PROFILE_PAGES_H
#include <sqlite3.h>

// Shared by the HTTP and in-memory diagnostics. Never reset a connection
// counter, as each statement also contributes to its enclosing transaction.
typedef struct {unsigned hits,misses,writes,spills,cache_bytes;} ProfilePages;

static inline unsigned page_counter(sqlite3 *db,int kind){
    int current=0,peak;
    sqlite3_db_status(db,kind,&current,&peak,0);
    return (unsigned)current;
}

static inline ProfilePages profile_pages(sqlite3 *db){
    if(!db)return (ProfilePages){0};
    return (ProfilePages){page_counter(db,SQLITE_DBSTATUS_CACHE_HIT),page_counter(db,SQLITE_DBSTATUS_CACHE_MISS),
        page_counter(db,SQLITE_DBSTATUS_CACHE_WRITE),page_counter(db,SQLITE_DBSTATUS_CACHE_SPILL),
        page_counter(db,SQLITE_DBSTATUS_CACHE_USED)};
}

// Unsigned subtraction tolerates rollover. Occupancy is a gauge and
// retains the final sample even when the cache shrinks during a call.
static inline ProfilePages profile_page_delta(ProfilePages after,ProfilePages before){
    return (ProfilePages){after.hits-before.hits,after.misses-before.misses,after.writes-before.writes,
                          after.spills-before.spills,after.cache_bytes};
}
#endif
