#ifndef CARGO_STORE_H
#define CARGO_STORE_H
#include <jansson.h>
#include <sqlite3.h>
int init_store(sqlite3 *db);
int import_statement(sqlite3 *db,json_t *preview,const char *revision,json_t **out);
int read_state(sqlite3 *db,json_t **out);
int update_state(sqlite3 *db,json_t *input,json_t **out);
int scan_arrival(sqlite3 *db,json_t *input,json_t **out);
int save_manual(sqlite3 *db,json_t *input,json_t **out);
int write_manual(sqlite3 *db,json_t *input,char batch[36]);
int update_parcel(sqlite3 *db,json_t *input,json_t **out);
int update_loads(sqlite3 *db,json_t *input,json_t **out);
int update_person(sqlite3 *db,json_t *input,json_t **out);
int remove_record(sqlite3 *db,json_t *input,json_t **out);
int allocate_refund(sqlite3 *db,json_t *input,json_t **out);
bool market_id(const char *id);
bool market_photo(const char *market,const char *path);
int market_batch(sqlite3 *db,json_t *rows,json_t *batch);
int market_link(sqlite3 *db,json_t *row);
int market_details(sqlite3 *db,json_t *items);
bool valid_order_source(const char *id,const char *original,const char *sku);
int import_orders(sqlite3 *db,json_t *input,json_t **out);
#endif
