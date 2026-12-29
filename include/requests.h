#ifndef CARGO_REQUESTS_H
#define CARGO_REQUESTS_H
#include "accounts.h"
#include <event2/http.h>
#include <stdint.h>

typedef struct Payload Payload;
enum ReadSnapshot { NO_SNAPSHOT, STATE_SNAPSHOT, PDD_SNAPSHOT, READ_SNAPSHOTS };

// The HTTP object belongs to the event loop. A worker can read an immutable
// small body or own a separate buffer containing the entire large upload.
typedef struct Request {
    struct Request *next;
    struct evhttp_request *http;
    struct evbuffer *upload;
    enum evhttp_cmd_type method;
    enum ReadSnapshot snapshot;
    uint64_t reader_hint,reader_group;
    const char *path,*type,*space,*format,*revision,*body;
    size_t length;
    Session session;
    int status;
    bool unchanged,vary_encoding,accept_zstd,workspace_write;
    const char *challenge;
    Payload *payload;
#ifdef CARGO_SERVER_TIMING
    double submitted,finished;
    const char *worker;
    unsigned request_id,waited_for;
    const char *wait_reason;
    char backlog[176];
    size_t count;
    char metrics[48][288];
#endif
} Request;

typedef struct Requests Requests;
// Higher-priority representations come first. The smaller compressed
// variants can serve large snapshots even when the JSON exceeds the budget.
enum SnapshotKey { ZSTD_STATE, ZSTD_PDD, JSON_STATE, JSON_PDD, SNAPSHOT_COUNT };
typedef struct {
    Payload *saved;
    Payload *sending; // weak reference, never extends the body's lifetime
} SnapshotSlot;
// Each worker owns a single secondary connection. Only readers keep
// snapshots. Data versions never cross connections.
typedef struct {
    sqlite3 *secondary;
    uint32_t version,workspace_version;
    sqlite3_int64 account;
    char space[25];
    json_t *account_view; // Public page fields for a secondary workspace.
    SnapshotSlot slots[SNAPSHOT_COUNT];
} WorkspaceCache;
// Store at most one successfully imported list of normalized operations.
// Neither the original PDF nor pdftotext output belongs to this cache.
typedef struct {
    StatementRows rows;
    ImportVersion imported;
    char space[25];
    unsigned char digest[crypto_generichash_BYTES];
    size_t bytes;
} StatementCache;
typedef struct {
    WorkspaceCache workspace;
    StatementCache statement;
    sqlite3_stmt *session_lookup;
} WorkerCache;
void workspace_cache_clear(WorkspaceCache *cache);
void statement_cache_clear(StatementCache *cache);
// The prepared page and its data version must follow the same connection.
typedef struct { sqlite3 *db; WorkspaceCache workspace; } FirstReader;
Requests *requests_start(struct event_base *base,const char *file,FirstReader *first);
bool requests_push(Requests *pool,Request *request);
void requests_stop(Requests *pool);
void requests_free(Requests *pool,struct evhttp *server);
void run_request(sqlite3 *db,Request *request,WorkerCache *cache);
void finish_request(Request *request);
#endif
