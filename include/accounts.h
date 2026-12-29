#ifndef CARGO_ACCOUNTS_H
#define CARGO_ACCOUNTS_H
#ifdef _WIN32
#include <winsock2.h>
#include <ws2tcpip.h>
#endif
#include "store.h"
#include <sodium.h>

typedef struct {
    sqlite3_int64 id;
    char login[65],space[25];
    bool root,granted;
} Account;

int ai_key_init(sqlite3 *db);
bool ai_info(sqlite3 *db,const Account *a,json_t *info);
int accounts_init(sqlite3 *db);
bool setup_needed(sqlite3 *db);
bool existing_only(void);
bool registration_open(sqlite3 *db);
int set_registration(sqlite3 *db,const Account *a,json_t *in,json_t **out);
typedef struct {
    const char *cookie;
    char set_cookie[180];
    sqlite3_int64 issued_for; // Reader scheduling only, never an authorization result.
} Session;
int account_access(sqlite3 *db,Session *session,const char *op,json_t *in,json_t **out);
int session_account(sqlite3 *db,sqlite3_stmt **lookup,const Session *session,Account *a);
// Opaque process-local scheduling hints. Never used to authorize a request.
typedef struct { uint64_t client,group; } ReaderRoute;
uint64_t session_tag(const unsigned char *key,const char *cookie);
uint64_t account_tag(const unsigned char *key,sqlite3_int64 id);
size_t restore_routes(sqlite3 *db,const unsigned char *key,ReaderRoute *routes,int limit);
bool active_owner(sqlite3 *db,Account *a);
json_t *account_info(const Account *a);
sqlite3 *workspace(sqlite3 *db,const Account *a,bool create);
int personal_link(sqlite3 *db,const Account *a,json_t *in,json_t **out);
int personal_report(sqlite3 *master,json_t *in,json_t **out);
int ai_request(sqlite3 *master,sqlite3 *db,const Account *a,const char *op,json_t *in,json_t **out);
int save_translation(sqlite3 *db,json_t *in,json_t **out);
// The opaque result is either a validated SQLite JSON aggregate or a
// plan with marketplace aliases. Pass only this result to encode_pdd.
int read_pdd(sqlite3 *db,json_t **out);
char *encode_pdd(json_t *data);
#endif
