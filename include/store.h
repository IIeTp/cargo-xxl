#ifndef CARGO_STORE_H
#define CARGO_STORE_H
#include <jansson.h>
#include <sqlite3.h>
#include "timing.h"
// A shallow copy from Jansson can lack keys if allocation failed while
// inserting them. Never use a partial copy for a write or a response.
static inline json_t *copy_fields(json_t *source){
    json_t *copy=json_copy(source);
    if(json_object_size(copy)==json_object_size(source))return copy;
    json_decref(copy);
    return NULL;
}
int init_store(sqlite3 *db);
// The caller owns one buffer of ranked payments. Only non-PDD CNY
// charges can reclassify operations from earlier versions.
typedef struct {void *data;size_t bytes,count;bool shops;} StatementRows;
int encode_rows(json_t *preview,const char *revision,StatementRows *out);
// Only meaningful for the same statement on one persistent connection.
typedef struct {unsigned int value;bool valid;} ImportVersion;
int import_statement(sqlite3 *db,const StatementRows *rows,const char *revision,ImportVersion *prior,json_t **out,bool *unchanged);
// The full snapshot stores bulk tables as pre-encoded JSON internally.
// In rows-v1 orders and ledger contain comma-separated array contents.
// Add account information, then use encode_state for the public JSON shape.
json_t *copy_table(const char *body,size_t bytes);
int read_state(sqlite3 *db,json_t **out,bool rows);
char *encode_state(json_t *state);
char *encode_report(json_t *report);
int read_recipient_report(sqlite3 *db,const char *name,const char *display,json_t **out);
int update_state(sqlite3 *db,json_t *input,json_t **out);
int scan_arrival(sqlite3 *db,json_t *input,json_t **out);
int save_manual(sqlite3 *db,json_t *input,json_t **out);
int write_manual(sqlite3 *db,json_t *input,char batch[36]);
int update_parcel(sqlite3 *db,json_t *input,json_t **out);
int update_loads(sqlite3 *db,json_t *input,json_t **out);
int update_person(sqlite3 *db,json_t *input,json_t **out);
char *encode_people(json_t *people);
int remove_record(sqlite3 *db,json_t *input,json_t **out);
int allocate_refund(sqlite3 *db,json_t *input,json_t **out);
bool market_id(const char *id);
bool market_photo(const char *market,const char *path);
int market_batch(sqlite3 *db,json_t *rows,json_t *batch,bool compact,size_t *boxes);
enum { order_group=8,bulk_group=32 };
typedef struct {
    sqlite3_stmt *line,*allocation;
#ifdef CARGO_SERVER_TIMING
    ProfileCalls insert_market_line,insert_allocation;
#endif
} MarketWrites;
int market_link(sqlite3 *db,MarketWrites *writes,json_t **rows,int count);
bool valid_order_source(const char *id,const char *original,const char *sku);
int import_orders(sqlite3 *db,json_t *input,json_t **out);
#endif
