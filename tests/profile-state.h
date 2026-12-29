// Preincluded only when building the state benchmark.
#include <sqlite3.h>
#include <jansson.h>
#include <stdlib.h>
#include "cargo.h"
void *profile_buffer(void *ptr,size_t count,size_t size,const char *op,const char *file,const char *caller,int line);
#define malloc(size) profile_buffer(NULL,1,(size),"malloc",__FILE__,__func__,__LINE__)
#define realloc(ptr,size) profile_buffer((ptr),1,(size),"realloc",__FILE__,__func__,__LINE__)
#define calloc(count,size) profile_buffer(NULL,(count),(size),"calloc",__FILE__,__func__,__LINE__)
// Count allocations at the innermost active phase only. Use the same
// call sites as the HTTP profiler, without enabling server timings.
typedef struct ProfileOwner {
    struct ProfileOwner *parent;
    json_int_t calls,bytes;
    sqlite3_int64 sqlite_before,sqlite_children;
} ProfileOwner;
void profile_begin(ProfileOwner *owner,const char *name);
void profile_end(ProfileOwner *owner,const char *name,const char *file,const char *caller,int line);
#ifdef CARGO_CALLGRIND
typedef struct {
    ProfileOwner owner;
    const char *phase;
    bool selecting;
    int line;
} InstructionCursor;
void cursor_begin(InstructionCursor *c,const char *selection,const char *packing);
int cursor_step(sqlite3_stmt *st);
void cursor_end(InstructionCursor *c,const char *file,const char *caller);
#define PROFILE_CURSOR(cursor,db,select,build) \
    InstructionCursor cursor={.line=__LINE__}; \
    cursor_begin(&(cursor),#select,#build)
#define PROFILE_NEXT(cursor,st) ((cursor).phase?cursor_step(st):sqlite3_step(st))
#define PROFILE_CURSOR_END(cursor,db) cursor_end(&(cursor),__FILE__,__func__)
#endif
#define PROFILE_PHASE(name,operation) do { \
    ProfileOwner owner_={0}; \
    profile_begin(&owner_,#name); \
    operation; \
    profile_end(&owner_,#name,__FILE__,__func__,__LINE__); \
} while(0)
bool profile_allocate(int32_t charge,const int32_t *weights,int32_t count,int32_t *parts,
                      const char *file,const char *caller,int line);
#define cargo_allocate(charge,w,n,out) profile_allocate((charge),(w),(n),(out),__FILE__,__func__,__LINE__)
json_t *profile_pack(const char *file,const char *caller,int line,const char *format,...);
#define json_pack(...) profile_pack(__FILE__,__func__,__LINE__,__VA_ARGS__)
int profile_step(sqlite3_stmt *st,const char *file,const char *caller,int line);
int profile_bind_text(sqlite3_stmt *st,int index,const char *value,int size,sqlite3_destructor_type release,
                      const char *file,const char *caller,int line);
int profile_prepare(sqlite3 *db,const char *sql,int bytes,sqlite3_stmt **st,const char **tail,
                    const char *file,const char *caller,int line);
int profile_exec(sqlite3 *db,const char *sql,sqlite3_callback callback,void *arg,char **error,
                 const char *label,const char *file,const char *caller,int line);
#define sqlite3_step(st) profile_step((st),__FILE__,__func__,__LINE__)
#ifdef CARGO_PROFILE_VM
int profile_finalize(sqlite3_stmt *st);
#define sqlite3_finalize(st) profile_finalize(st)
#endif
#define sqlite3_bind_text(st,i,v,n,d) profile_bind_text((st),(i),(v),(n),(d),__FILE__,__func__,__LINE__)
#define sqlite3_prepare_v2(db,sql,n,st,tail) profile_prepare((db),(sql),(n),(st),(tail),__FILE__,__func__,__LINE__)
#define sqlite3_exec(db,sql,cb,arg,err) profile_exec((db),(sql),(cb),(arg),(err),#sql,__FILE__,__func__,__LINE__)
