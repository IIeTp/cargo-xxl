#ifndef CARGO_ACCOUNTS_H
#define CARGO_ACCOUNTS_H
#ifdef _WIN32
#include <winsock2.h>
#include <ws2tcpip.h>
#endif
#include "store.h"
#include <event2/http.h>
#include <sodium.h>

typedef struct {
    sqlite3_int64 id;
    char login[65],space[25];
    bool root,granted;
} Account;

int ai_key_init(sqlite3 *db);
void ai_info(sqlite3 *db,const Account *a,json_t *info);
int accounts_init(sqlite3 *db);
bool setup_needed(sqlite3 *db);
bool existing_only(void);
bool registration_open(sqlite3 *db);
int set_registration(sqlite3 *db,const Account *a,json_t *in,json_t **out);
int account_access(sqlite3 *db,struct evhttp_request *r,const char *op,json_t *in,json_t **out);
bool session_account(sqlite3 *db,struct evhttp_request *r,Account *a);
json_t *account_info(const Account *a);
sqlite3 *workspace(sqlite3 *db,const Account *a,bool create);
int personal_link(sqlite3 *db,const Account *a,json_t *in,json_t **out);
int personal_report(sqlite3 *master,json_t *in,json_t **out);
int ai_request(sqlite3 *master,sqlite3 *db,const Account *a,const char *op,json_t *in,json_t **out);
int save_translation(sqlite3 *db,json_t *in,json_t **out);
int read_pdd(sqlite3 *db,json_t **out);
#endif
