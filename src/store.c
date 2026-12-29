#include "accounts.h"
#include "cargo.h"
#include "import.h"
#include "timing.h"
#include <stdckdint.h>
#include <stdlib.h>
#include <string.h>

static sqlite3_stmt *prepare(sqlite3 *db,const char *sql){
    sqlite3_stmt *st=NULL;
    if(sqlite3_prepare_v2(db,sql,-1,&st,NULL)!=SQLITE_OK)return NULL;
    return st;
}

static const char *text(sqlite3_stmt *st,int n){
    return (const char *)sqlite3_column_text(st,n);
}
static int64_t number(json_t *obj,const char *key){
    json_t *n=json_object_get(obj,key);
    return json_is_integer(n)?json_integer_value(n):-1;
}
static bool bounded(int64_t n){return n>=0 && n<=999999999;}

// Split whole kopecks, with ties going to the earliest purchase. Keep the
// unweighed mass as one pool, even when it is less than one gram per parcel.
static int64_t even_share(int64_t total,size_t count,size_t i){
    return total/(int64_t)count+((int64_t)i<total%(int64_t)count);
}
// Keep the first ID directly. Replacing the value on the second purchase
// preserves the parcel's insertion order for rounding.
static bool add_unweighed(json_t *missing,const char *parcel,const char *id){
    json_t *items=json_object_get(missing,parcel);
    if(!items)return json_object_set_new(missing,parcel,json_string(id))==0;
    if(json_is_string(items)){
        json_t *list=json_array();
        if(!list||json_array_append(list,items)){json_decref(list);return false;}
        if(json_object_set_new(missing,parcel,list))return false;
        items=list;
    }
    return json_array_append_new(items,json_string(id))==0;
}
static bool split_estimates(json_t *unweighed,int64_t grams,int64_t remaining,json_t *delivery,json_t *estimates){
    const char *parcel;
    json_t *items;
    size_t index=0;
    json_object_foreach(unweighed,parcel,items){
        const int64_t share=even_share(remaining,json_object_size(unweighed),index++);
        const bool single=json_is_string(items);
        const size_t count=single?1:json_array_size(items);
        const double weight=(double)grams/(double)json_object_size(unweighed)/(double)count;
        for(size_t i=0;i<count;i++){
            const char *id=json_string_value(single?items:json_array_get(items,i));
            if(estimates&&json_object_set_new(estimates,id,json_real(weight)))return false;
            if(json_object_set_new(delivery,id,json_integer(even_share(share,count,i))))return false;
        }
    }
    return true;
}

static int allocate_delivery(json_t *shipment,json_t *load,json_t *delivery,json_t *estimates,
                             const char *recipient){
    if(!json_is_integer(json_object_get(shipment,"gross")))return 200;
    const bool awaiting_tare=json_is_null(json_object_get(shipment,"tare"));
    int32_t gross=(int32_t)number(shipment,"gross");
    int32_t tare=awaiting_tare?0:(int32_t)number(shipment,"tare");
    int32_t charge=(int32_t)number(shipment,"charge");
    json_t *weighed=json_object_get(load,"weighed"),*missing=json_object_get(load,"missing");
    json_t *owners=json_object_get(load,"owners");
    // Both queries return one row per order. Jansson iterates the weight
    // map in insertion order, so its owners need no second copy of the IDs.
    if(json_array_size(owners)!=json_object_size(weighed))return 500;
    const char *id,*who;
    json_t *grams,*group;
    int64_t used=0;
    json_object_foreach(weighed,id,grams){
        used+=json_integer_value(grams);
        if(used>gross-tare)return 422;
    }
    // Even before pricing, weighed goods cannot exceed the gross weight.
    if(awaiting_tare)return 200;
    const bool estimating=used<gross-tare&&(json_object_size(missing)>0||json_is_true(json_object_get(load,"hasMissing")));
    // With estimates, round the measured subtotal once, then split the exact
    // balance. Keep the existing per-recipient rounding for weighed loads.
    int64_t remaining=charge;
    json_t *groups=json_object();
    int status=200;
    if(!groups)return 500;
    // The ordered weight map is already the complete rounding group
    // while there are estimates. Share it without copying purchase IDs.
    size_t owner=0;
    if(estimating){
        if(used&&json_object_set(groups,"",weighed)){status=500;goto done;}
    }else json_object_foreach(weighed,id,grams){
        who=json_string_value(json_array_get(owners,owner++));
        if(recipient&&strcmp(who,recipient))continue;
        if(!*who){
            int64_t price=cargo_delivery(charge,gross,tare,(int32_t)json_integer_value(grams));
            if(json_object_set_new(delivery,id,json_integer(price))){status=500;goto done;}
            continue;
        }
        group=json_object_get(groups,who);
        if(!group){
            group=json_object();
            if(json_object_set_new(groups,who,group)){status=500;goto done;}
        }
        if(json_object_set(group,id,grams)){status=500;goto done;}
    }
    json_object_foreach(groups,who,group){
        size_t n=json_object_size(group),index=0;
        int32_t *weights=calloc(n,sizeof(*weights)), *parts=calloc(n,sizeof(*parts));
        if(!weights||!parts){free(weights);free(parts);status=500;goto done;}
        int32_t total=0;
        json_object_foreach(group,id,grams){
            weights[index]=(int32_t)json_integer_value(grams);
            total+=weights[index++];
        }
        int32_t cost=(int32_t)cargo_delivery(charge,gross,tare,total);
        remaining-=cost;
        if(!cargo_allocate(cost,weights,(int32_t)n,parts))status=500;
        index=0;
        json_object_foreach(group,id,grams){
            if(status!=200)break;
            int32_t price=parts[index++];
            if(recipient&&estimating&&strcmp(json_string_value(json_array_get(owners,index-1)),recipient))continue;
            if(json_object_set_new(delivery,id,json_integer(price))){
                status=500;break;
            }
        }
        free(weights);free(parts);
        if(status!=200)goto done;
    }
    if(estimating&&!recipient&&!split_estimates(missing,gross-tare-used,remaining,delivery,estimates))status=500;
done:
    json_decref(groups);
    return status;
}

// Each workspace runs its SQL programs under a single writer.
static const char recipient_schema[]={
#embed "recipients.sql" suffix(,)
0};
static const char bank_schema[]={
#embed "bank.sql" suffix(,)
0};
static const char load_schema[]={
#embed "loads.sql" suffix(,)
0};
static const char first_load[]={
#embed "upgrade-first-load.sql" suffix(,)
0};
static const char arrival_schema[]={
#embed "arrivals.sql" suffix(,)
0};
static const char localization_schema[]={
#embed "order-localization.sql" suffix(,)
0};
static const char localization_backfill[]={
#embed "localize-existing.sql" suffix(,)
0};
static const char localization_missing[]={
#embed "localize-missing.sql" suffix(,)
0};
static const char workspace_schema[]={
#embed "workspace.sql" suffix(,)
0};
static const char market_views[]={
#embed "market-views.sql" suffix(,)
0};
enum PageCache { MAIN_CACHE,TEMP_CACHE };
static bool set_cache_size(sqlite3 *db,enum PageCache which,int limit){
    char sql[48];
    sqlite3_snprintf(sizeof sql,sql,"PRAGMA %s.cache_size=%d",which==TEMP_CACHE?"temp":"main",limit);
    return sqlite3_exec(db,sql,NULL,NULL,NULL)==SQLITE_OK;
}

// Negative values are KiB. Preserve positive page counts and larger
// budgets. Zero is SQLite's default for the temporary database.
static bool raise_cache(sqlite3 *db,enum PageCache which,int limit,int *prior){
    sqlite3_stmt *st=prepare(db,which==TEMP_CACHE?"PRAGMA temp.cache_size":"PRAGMA main.cache_size");
    bool ok=st&&sqlite3_step(st)==SQLITE_ROW;
    if(ok)*prior=sqlite3_column_int(st,0);
    sqlite3_finalize(st);
    if(!ok||*prior>0||(*prior==0&&which==MAIN_CACHE)||*prior<=limit)return false;
    return set_cache_size(db,which,limit);
}
static int raise_main_cache(sqlite3 *db,int limit){
    int prior;
    return raise_cache(db,MAIN_CACHE,limit,&prior)?prior:0;
}

typedef struct {int prior;bool raised;} MatchingCache;
// ROLLBACK can reset a zero temp.cache_size when the temporary schema
// is unloaded. Restore the original limit after the transaction ends.
static void restore_matching_cache(sqlite3 *db,MatchingCache cache){
    if(cache.raised)set_cache_size(db,TEMP_CACHE,cache.prior);
}

static const char bank_match[]={
#embed "reconcile.sql" suffix(,)
0};
// Called inside the same write transaction as the import. Avoid preparing
// the whole reconciliation program if either side is empty. Return its
// final UPDATE count explicitly: sqlite3_changes still describes the prior
// write when the program is skipped.
static int match_payments(sqlite3 *db,MatchingCache *cache){
    // Both CNY and USD matches require a free purchase and an unused
    // retail debit. Occupied rows still participate in ambiguity checks
    // inside bank_match whenever there is anything left to assign.
    static const char possible[]={
#embed "matchable.sql" suffix(,)
    0};
    sqlite3_stmt *st=prepare(db,possible);
    if(!st)return -1;
    int rc=sqlite3_step(st);
    sqlite3_finalize(st);
    if(rc==SQLITE_DONE)return 0;
    if(rc!=SQLITE_ROW)return -1;
    // The rankings and assignment indexes use SQLite's separate temp
    // pager. Allow it to grow on demand only during reconciliation.
    cache->raised=raise_cache(db,TEMP_CACHE,-16384,&cache->prior);
    rc=sqlite3_exec(db,bank_match,NULL,NULL,NULL);
    return rc==SQLITE_OK?sqlite3_changes(db):-1;
}
static bool has_column(sqlite3 *db,const char *table,const char *column){
    return sqlite3_table_column_metadata(db,"main",table,column,NULL,NULL,NULL,NULL,NULL)==SQLITE_OK;
}
// With few missing flags, visiting just their order rows is cheaper than
// reading every title. Counts only choose a plan, never imply completeness.
static bool dense_localization(sqlite3 *db){
    sqlite3_stmt *s=prepare(db,"SELECT (SELECT count(*) FROM order_localization),(SELECT count(*) FROM orders)");
    bool dense=false;
    if(s&&sqlite3_step(s)==SQLITE_ROW){
        sqlite3_int64 flags=sqlite3_column_int64(s,0),orders=sqlite3_column_int64(s,1);
        dense=orders>0&&flags>=orders-orders/10;
    }
    sqlite3_finalize(s);
    return dense;
}
static bool init_workspace(sqlite3 *db){
    MatchingCache cache={0};
    bool typed=has_column(db,"pdd_details","product_type");
    bool legacy=typed&&!has_column(db,"order_localization","title_ru");
    if(sqlite3_exec(db,"BEGIN IMMEDIATE",NULL,NULL,NULL)!=SQLITE_OK)return false;
    sqlite3_stmt *schema=prepare(db,"PRAGMA user_version");
    int version=schema&&sqlite3_step(schema)==SQLITE_ROW?sqlite3_column_int(schema,0):-1;
    sqlite3_finalize(schema);
    if(version<0)goto fail;
    // Refresh the channel dictionary before installing bank.sql. A new
    // merchant is evidence from the PDF only, never inferred on upgrade.
    if(version<5&&sqlite3_exec(db,"DROP VIEW IF EXISTS bank_channels",NULL,NULL,NULL)!=SQLITE_OK)goto fail;
    // The old integer flag already used channel 1 for Pinduoduo and 0 for
    // unknown CNY payments. Rename in place so every id and FK survives.
    if(has_column(db,"bank_cny","pdd")&&sqlite3_exec(db,
        "ALTER TABLE bank_cny RENAME TO bank_operations;"
        "ALTER TABLE bank_operations RENAME COLUMN cny TO amount;"
        "ALTER TABLE bank_operations RENAME COLUMN pdd TO source;",NULL,NULL,NULL)!=SQLITE_OK)goto fail;
    // Install the new key rules once, including on existing workspaces.
    if(!has_column(db,"manual_items","batch")&&sqlite3_exec(db,
        "DROP VIEW IF EXISTS parcel_keys; DROP TRIGGER IF EXISTS parcel_rekey;",NULL,NULL,NULL)!=SQLITE_OK)goto fail;
    // Replace the read plans atomically, without touching orders or revisions.
    if(version<10&&sqlite3_exec(db,"DROP VIEW IF EXISTS automatic_bank_refunds; DROP VIEW IF EXISTS bank_refunds",
        NULL,NULL,NULL)!=SQLITE_OK)goto fail;
    if(version<7&&sqlite3_exec(db,"DROP VIEW IF EXISTS parcel_keys;",
        NULL,NULL,NULL)!=SQLITE_OK)goto fail;
    // Keep historical product_type columns intact. The standard table
    // uses order_id directly as its storage key, also for older status checks.
    bool copy_details=version<16&&!typed&&has_column(db,"pdd_details","order_id");
    if((version<9||copy_details)&&sqlite3_exec(db,
        "DROP VIEW IF EXISTS pdd_sync; DROP VIEW IF EXISTS order_sync; DROP VIEW IF EXISTS extension_sync;",
        NULL,NULL,NULL)!=SQLITE_OK)goto fail;
    // Replace both old tracking indexes with one normalized lookup that
    // also includes manual items. loads.sql creates it in this transaction.
    if(version<8&&sqlite3_exec(db,"DROP INDEX IF EXISTS orders_tracking; DROP INDEX IF EXISTS parcel_tracking;",
                              NULL,NULL,NULL)!=SQLITE_OK)goto fail;
    if(version<9&&sqlite3_exec(db,"DROP TRIGGER IF EXISTS parcel_rekey",NULL,NULL,NULL)!=SQLITE_OK)goto fail;
    // recipients.sql replaces the full index in the same transaction.
    if(version<14&&sqlite3_exec(db,"DROP INDEX IF EXISTS orders_recipient",NULL,NULL,NULL)!=SQLITE_OK)goto fail;
    int result;
    PROFILE_DB_PHASE(install_recipients,db,result=sqlite3_exec(db,recipient_schema,NULL,NULL,NULL));
    if(result!=SQLITE_OK)goto fail;
    PROFILE_DB_PHASE(install_bank,db,result=sqlite3_exec(db,bank_schema,NULL,NULL,NULL));
    if(result!=SQLITE_OK)goto fail;
    PROFILE_DB_PHASE(install_loads,db,result=sqlite3_exec(db,load_schema,NULL,NULL,NULL));
    if(result!=SQLITE_OK)goto fail;
    if(version==1){
        PROFILE_DB_PHASE(upgrade_first_load,db,result=sqlite3_exec(db,first_load,NULL,NULL,NULL));
        if(result!=SQLITE_OK)goto fail;
    }
    PROFILE_DB_PHASE(install_arrivals,db,result=sqlite3_exec(db,arrival_schema,NULL,NULL,NULL));
    if(result!=SQLITE_OK)goto fail;
    bool old_flags=has_column(db,"order_localization","type_ru");
    if((legacy||old_flags)&&sqlite3_exec(db,"DROP VIEW IF EXISTS pdd_sync",NULL,NULL,NULL)!=SQLITE_OK)goto fail;
    if((version<13||old_flags)&&sqlite3_exec(db,
        "DROP TRIGGER IF EXISTS localize_new_order; DROP TRIGGER IF EXISTS localize_imported_text;"
        "DROP TRIGGER IF EXISTS inherit_market_line;",NULL,NULL,NULL)!=SQLITE_OK)goto fail;
    if(old_flags&&sqlite3_exec(db,"ALTER TABLE order_localization DROP COLUMN type_ru;",NULL,NULL,NULL)!=SQLITE_OK)goto fail;
    // Keep accepted translations, including non-Cyrillic text. Copy them
    // before filling any missing rows from the purchase text.
    bool copy_flags=version<11&&has_column(db,"order_localization","title_ru");
    if(copy_flags&&sqlite3_exec(db,
        "ALTER TABLE order_localization RENAME TO old_localization;",NULL,NULL,NULL)!=SQLITE_OK)goto fail;
    PROFILE_DB_PHASE(install_localization,db,result=sqlite3_exec(db,localization_schema,NULL,NULL,NULL));
    if(result!=SQLITE_OK)goto fail;
    if(copy_flags&&sqlite3_exec(db,
        "INSERT INTO order_localization SELECT order_id,title_ru,variant_ru FROM old_localization ORDER BY order_id;"
        "DROP TABLE old_localization;",NULL,NULL,NULL)!=SQLITE_OK)goto fail;
    // Both the original two-shop CHECK and the v4-v14 three-shop IN list
    // need replacement. Move the parent and both children together with
    // foreign keys enabled, inside the workspace transaction.
    bool migrate=version<15&&has_column(db,"market_lines","market");
    bool omissions=migrate&&has_column(db,"market_omissions","line");
    if(migrate&&sqlite3_exec(db,
        "DROP VIEW IF EXISTS market_parcels; DROP TRIGGER IF EXISTS inherit_market_line;"
        "ALTER TABLE market_allocations RENAME TO old_allocations;"
        "ALTER TABLE market_lines RENAME TO old_lines;",NULL,NULL,NULL)!=SQLITE_OK)goto fail;
    if(omissions&&sqlite3_exec(db,"ALTER TABLE market_omissions RENAME TO old_omissions;",NULL,NULL,NULL)!=SQLITE_OK)goto fail;
    // ALTER TABLE validates the other views, including parcel_neighbours.
    // Wait until the schema has restored parcel_keys and bank_refunds.
    if(copy_details&&sqlite3_exec(db,
        "DROP INDEX IF EXISTS pdd_finished; ALTER TABLE pdd_details RENAME TO old_details;",
        NULL,NULL,NULL)!=SQLITE_OK)goto fail;
    PROFILE_DB_PHASE(install_workspace,db,result=sqlite3_exec(db,workspace_schema,NULL,NULL,NULL));
    if(result!=SQLITE_OK)goto fail;
    bool dense;
    PROFILE_DB_PHASE(check_localization,db,dense=dense_localization(db));
    if(dense)PROFILE_DB_PHASE(backfill_missing,db,result=sqlite3_exec(db,localization_missing,NULL,NULL,NULL));
    else PROFILE_DB_PHASE(backfill_localization,db,result=sqlite3_exec(db,localization_backfill,NULL,NULL,NULL));
    if(result!=SQLITE_OK)goto fail;
    if(copy_details&&sqlite3_exec(db,
        "INSERT INTO pdd_details(order_id,stage,goods_id,sku_id) "
        "SELECT order_id,stage,goods_id,sku_id FROM old_details ORDER BY order_id; DROP TABLE old_details;",
        NULL,NULL,NULL)!=SQLITE_OK)goto fail;
    if(migrate){
        if(sqlite3_exec(db,
            "INSERT INTO market_lines SELECT id,market,account,external_id,line_id FROM old_lines;"
            "INSERT INTO market_allocations SELECT order_id,line,part FROM old_allocations;"
            "DROP TABLE old_allocations;",NULL,NULL,NULL)!=SQLITE_OK)goto fail;
        if(omissions&&sqlite3_exec(db,
            "INSERT INTO market_omissions SELECT line,part,qty FROM old_omissions;"
            "DROP TABLE old_omissions;",NULL,NULL,NULL)!=SQLITE_OK)goto fail;
        if(sqlite3_exec(db,"DROP TABLE old_lines;",NULL,NULL,NULL)!=SQLITE_OK)goto fail;
    }
    // Install the inheritance trigger only AFTER copying the allocations.
    // An existing part may already have its own edited title and recipient.
    PROFILE_DB_PHASE(install_market_views,db,result=sqlite3_exec(db,market_views,NULL,NULL,NULL));
    if(result!=SQLITE_OK)goto fail;
    // Before per-field flags, a saved type identified an accepted translation,
    // including Latin brand names identical to the original. Leave old text intact.
    if(legacy&&sqlite3_exec(db,
        "INSERT INTO order_localization(order_id,title_ru,variant_ru) "
        "SELECT id,1,variant<>'' FROM orders JOIN pdd_details ON order_id=id WHERE product_type<>'' "
        "ON CONFLICT(order_id) DO UPDATE SET title_ru=1,variant_ru=excluded.variant_ru",NULL,NULL,NULL)!=SQLITE_OK)goto fail;
    if(typed&&(legacy||old_flags)){
        sqlite3_stmt *s=prepare(db,"SELECT 1 FROM pdd_details WHERE product_type<>'' LIMIT 1");
        if(!s)goto fail;
        int rc=sqlite3_step(s);sqlite3_finalize(s);
        if(rc==SQLITE_DONE){
            if(sqlite3_exec(db,"ALTER TABLE pdd_details DROP COLUMN product_type",NULL,NULL,NULL)!=SQLITE_OK)goto fail;
        }else if(rc!=SQLITE_ROW)goto fail;
    }
    if(version<3){
        // Existing workspaces can already have both halves of a checkout.
        // bank_match only fills unpriced, unlinked orders. Its final UPDATE
        // tells us if open tabs need to refresh their revision.
        int priced=match_payments(db,&cache);
        if(priced<0)goto fail;
        if(priced&&sqlite3_exec(db,"UPDATE shipment SET version=version+1 WHERE id=1",NULL,NULL,NULL)!=SQLITE_OK)goto fail;
    }
    if(version<16&&sqlite3_exec(db,"PRAGMA user_version=16",NULL,NULL,NULL)!=SQLITE_OK)goto fail;
    if(sqlite3_exec(db,"COMMIT",NULL,NULL,NULL)==SQLITE_OK){
        restore_matching_cache(db,cache);
        return true;
    }
fail:
    sqlite3_exec(db,"ROLLBACK",NULL,NULL,NULL);
    restore_matching_cache(db,cache);
    return false;
}
int init_store(sqlite3 *db){
    // Set the persistent journal mode once per workspace at startup or
    // creation. A large import can spill dirty pages before it commits.
    // WAL lets readers keep the previous snapshot throughout that write.
    const char *file=sqlite3_db_filename(db,"main");
    if(file&&*file){
        const char *mode=getenv("CARGO_SQLITE_JOURNAL");
        if(!mode)mode="wal";
        const char *sql=!sqlite3_stricmp(mode,"wal")?"PRAGMA journal_mode=WAL":
                        !sqlite3_stricmp(mode,"delete")?"PRAGMA journal_mode=DELETE":NULL;
        if(!sql)return 500;
        sqlite3_stmt *journal=prepare(db,sql);
        bool ok=journal&&sqlite3_step(journal)==SQLITE_ROW&&
                !sqlite3_stricmp(text(journal,0),mode);
        if(sqlite3_finalize(journal)!=SQLITE_OK||!ok)return 500;
    }
    if(sqlite3_exec(db,"PRAGMA foreign_keys=ON",NULL,NULL,NULL)!=SQLITE_OK)return 500;
    if(!has_column(db,"bank_markups","base_cny")&&
       sqlite3_exec(db,"DROP VIEW IF EXISTS bank_refunds",NULL,NULL,NULL)!=SQLITE_OK)return 500;
    bool installed;
    PROFILE_DB_PHASE(init_workspace,db,installed=init_workspace(db));
    if(!installed)return 500;
    // charge remains the complete BYN cost. Old loads have no separate local leg.
    if(!has_column(db,"loads","local_charge")&&
       sqlite3_exec(db,"ALTER TABLE loads ADD COLUMN local_charge INTEGER NOT NULL DEFAULT 0 "
            "CHECK(local_charge BETWEEN 0 AND coalesce(charge,0))",NULL,NULL,NULL)!=SQLITE_OK)return 500;
    // The existing CHECK requires a numeric tare on priced loads. Preserve
    // every existing value (including 0) and flag only new, explicit blanks.
    if(!has_column(db,"loads","tare_pending")&&
       sqlite3_exec(db,"ALTER TABLE loads ADD COLUMN tare_pending INTEGER NOT NULL DEFAULT 0 "
            "CHECK(tare_pending=0 OR (tare_pending=1 AND tare IS 0))",NULL,NULL,NULL)!=SQLITE_OK)return 500;
    return 200;
}
// Share repeated dates or recipients within one read. Return an owned reference.
static json_t *shared_string(json_t *strings,const char *value){
    json_t *item=json_object_get(strings,value);
    if(item)return json_incref(item);
    item=json_string(value);
    if(json_object_size(strings)<1024)json_object_set(strings,value,item);
    return item;
}

// SQLite escapes JSON but can pass through malformed UTF-8. Skip whole
// words of ASCII punctuation, dates and identifiers. Check each non-ASCII
// sequence before copying, including the limits on its first continuation.
static bool valid_table(const char *body,size_t bytes){
    if(!body)return false;
    const unsigned char *p=(const unsigned char *)body,*end=p+bytes;
    while(p<end){
        if(end-p>=8){
            uint64_t word;
            memcpy(&word,p,sizeof word);
            uint64_t high=word&UINT64_C(0x8080808080808080);
            if(!high){p+=8;continue;}
#if defined(__GNUC__) && defined(__BYTE_ORDER__) && __BYTE_ORDER__==__ORDER_LITTLE_ENDIAN__
            // Stop at the first non-ASCII byte. Four complete pairs with
            // leads D0..DF (including Cyrillic) and tails 80..BF are
            // always valid. All other sequences use the checks below.
            if(*p<0x80)p+=(unsigned)__builtin_ctzll(high)/8;
            else if((word&UINT64_C(0xc0f0c0f0c0f0c0f0))==UINT64_C(0x80d080d080d080d0)){
                p+=8;
                continue;
            }
#endif
        }
        unsigned char c=*p++;
        if(c<0x80)continue;
        if(c<0xc2||c>0xf4||p==end||(*p&0xc0)!=0x80)return false;
        if(c<0xe0){p++;continue;}
        if(end-p<2||(p[1]&0xc0)!=0x80)return false;
        if(c<0xf0){
            if((c==0xe0&&*p<0xa0)||(c==0xed&&*p>=0xa0))return false;
            p+=2;
        }else{
            if((c==0xf0&&*p<0x90)||(c==0xf4&&*p>=0x90)||end-p<3||(p[2]&0xc0)!=0x80)return false;
            p+=3;
        }
    }
    return true;
}
json_t *copy_table(const char *body,size_t bytes){
    return valid_table(body,bytes)?json_stringn_nocheck(body,bytes):NULL;
}

// The JSON aggregates are TEXT. Get the UTF-8 length first so SQLite
// converts UTF-16 databases before returning the bytes. Requesting a
// terminator can copy the whole aggregate. Empty blobs have no pointer.
static const char *table_bytes(sqlite3_stmt *st,int col,size_t *bytes){
    *bytes=(size_t)sqlite3_column_bytes(st,col);
    return *bytes?sqlite3_column_blob(st,col):text(st,col);
}

// Accept only the output of the JSON aggregate queries below.
static bool save_table(json_t *state,const char *name,sqlite3_stmt *row,int col){
    size_t bytes;
    const char *body=table_bytes(row,col,&bytes);
    if(!body)return false;
    json_t *value=copy_table(body,bytes);
    return value&&json_object_set_new(state,name,value)==0;
}

static int read_orders(sqlite3 *db,json_t *state){
    static const char sql[]={
#embed "read-orders.sql" suffix(,)
    0};
    sqlite3_stmt *st=prepare(db,sql);
    if(!st)return 500;
    bool ok=sqlite3_step(st)==SQLITE_ROW&&save_table(state,"orders",st,0)&&
            save_table(state,"saved",st,1)&&save_table(state,"manual",st,2);
    return sqlite3_finalize(st)==SQLITE_OK&&ok?200:500;
}

static int check_row_cache(sqlite3 *db,sqlite3_int64 last){
    // Both ascending and descending IDs traverse adjacent index leaves.
    // Sample a bounded prefix. This is only a memory hint, never a filter.
    sqlite3_stmt *st=prepare(db,
        "SELECT min(id<prev)<>max(id<prev) FROM ("
        " SELECT id,lag(id) OVER (ORDER BY position) AS prev FROM orders ORDER BY position LIMIT 64)");
    bool scattered=st&&sqlite3_step(st)==SQLITE_ROW&&sqlite3_column_int(st,0);
    sqlite3_finalize(st);
    if(!scattered)return 0;
    // The shuffled read profile revisits ~1 page of metadata and index
    // leaves per 32 positions. Round up in 4 MiB increments and bound
    // the hint even if most of the older positions have been deleted.
    int mib=last<=65536?8:last<=98304?12:16;
    return raise_main_cache(db,-1024*mib);
}

// Choose the row layout inside the same read transaction as the query.
// If the probe fails, use the complete joins.
enum RowPlan { ALL_ROWS=0, UNLINKED_ROWS=1, PRICED_ROWS=2 };
static enum RowPlan row_plan(sqlite3 *db){
    sqlite3_stmt *st=prepare(db,
        "SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM load_items)"
        " AND NOT EXISTS(SELECT 1 FROM bank_links) THEN 1"
        " WHEN NOT EXISTS(SELECT 1 FROM orders WHERE cny IS NULL)"
        " AND NOT EXISTS(SELECT 1 FROM pdd_refunds)"
        " AND NOT EXISTS(SELECT 1 FROM loads WHERE status='delivered') THEN 2 ELSE 0 END"
        " WHERE NOT EXISTS(SELECT 1 FROM manual_items)"
        " AND NOT EXISTS(SELECT 1 FROM parcel_statuses)"
        " AND NOT EXISTS(SELECT 1 FROM parcel_arrivals)");
    int plan=st&&sqlite3_step(st)==SQLITE_ROW?sqlite3_column_int(st,0):0;
    sqlite3_finalize(st);
    return (enum RowPlan)plan;
}

static int read_rows(sqlite3 *db,json_t *state,enum RowPlan plan){
    static const char priced[]={
#embed "read-priced-rows.sql" suffix(,)
    0};
    static const char simple[]={
#embed "read-unlinked-rows.sql" suffix(,)
    0};
    static const char sql[]={
#embed "read-rows.sql" suffix(,)
    0};
    sqlite3_stmt *st;
    const char *query=plan==UNLINKED_ROWS?simple:plan==PRICED_ROWS?priced:sql;
    PROFILE_DB_PHASE(prepare_rows,db,st=prepare(db,query));
    if(!st)return 500;
    int rc;
    if(plan==UNLINKED_ROWS)PROFILE_SQL_STEP(select_unlinked_rows,db,st,rc);
    else if(plan==PRICED_ROWS)PROFILE_SQL_STEP(select_priced_rows,db,st,rc);
    else PROFILE_SQL_STEP(select_rows,db,st,rc);
    const char *body;
    size_t bytes=0;
    PROFILE_PHASE(fetch_order_rows,body=rc==SQLITE_ROW?table_bytes(st,0,&bytes):NULL);
    bool ok;
    PROFILE_PHASE(validate_order_rows,ok=valid_table(body,bytes));
    if(ok)PROFILE_PHASE(copy_order_rows,ok=json_object_set_new(state,"orders",json_stringn_nocheck(body,bytes))==0);
    ok=ok&&save_table(state,"manual",st,1)&&json_object_set_new(state,"rowFormat",json_integer(1))==0;
    return sqlite3_finalize(st)==SQLITE_OK&&ok?200:500;
}

static int read_market_details(sqlite3 *db,json_t *state){
    static const char sql[]={
#embed "read-market-details.sql" suffix(,)
    0};
    sqlite3_stmt *st=prepare(db,sql);
    if(!st)return 500;
    sqlite3_str *out=sqlite3_str_new(db);
    sqlite3_str_appendchar(out,1,'[');
    int rc;
    PROFILE_CURSOR(cursor,db,select_market_details,pack_market_details);
    while((rc=PROFILE_NEXT(cursor,st))==SQLITE_ROW){
        const char *boxes=text(st,1);
        int length=sqlite3_column_bytes(st,1);
        if(!boxes||length<2){rc=SQLITE_ERROR;break;}
        if(length==2)continue; // No surviving boxes.
        const char *fields=text(st,0);
        int bytes=sqlite3_column_bytes(st,0);
        if(!fields||bytes<2||fields[bytes-1]!=']'){rc=SQLITE_ERROR;break;}
        // Both arrays come from SQLite. Insert the box list before the
        // closing bracket instead of parsing each list back through json().
        if(sqlite3_str_length(out)>1)sqlite3_str_appendchar(out,1,',');
        sqlite3_str_append(out,fields,bytes-1);
        sqlite3_str_appendchar(out,1,',');
        sqlite3_str_append(out,boxes,length);
        sqlite3_str_appendchar(out,1,']');
        if(sqlite3_str_errcode(out)!=SQLITE_OK)break;
    }
    sqlite3_str_appendchar(out,1,']');
    PROFILE_CURSOR_END(cursor,db);
    int size=sqlite3_str_length(out);
    char *data=sqlite3_str_finish(out);
    bool ok=sqlite3_finalize(st)==SQLITE_OK&&rc==SQLITE_DONE&&data;
    json_t *value;
    PROFILE_PHASE(copy_market_details,value=ok?copy_table(data,(size_t)size):NULL);
    sqlite3_free(data);
    return value&&json_object_set_new(state,"marketDetails",value)==0?200:500;
}

static int read_catalog(sqlite3 *db,json_t *state,bool markets){
    static const char sql[]={
#embed "read-catalog.sql" suffix(,)
    0};
    static const char pdd[]={
#embed "read-pdd.sql" suffix(,)
    0};
    sqlite3_stmt *st=prepare(db,markets?sql:pdd);
    if(!st)return 500;
    bool ok=sqlite3_step(st)==SQLITE_ROW&&save_table(state,"pdd",st,0);
    return sqlite3_finalize(st)==SQLITE_OK&&ok?200:500;
}

static int read_credit_links(sqlite3 *db,json_t *state){
    static const char sql[]={
#embed "read-credit-links.sql" suffix(,)
    0};
    sqlite3_stmt *st=prepare(db,sql);
    if(!st)return 500;
    bool ok=sqlite3_step(st)==SQLITE_ROW&&save_table(state,"creditLinks",st,0);
    return sqlite3_finalize(st)==SQLITE_OK&&ok?200:500;
}

static int read_ledger(sqlite3 *db,json_t *state,bool links_in_rows,bool plain){
    static const char ledger[]={
#embed "ledger.sql" suffix(,)
    0};
    static const char compact[]={
#embed "read-ledger.sql" suffix(,)
    0};
    static const char simple[]={
#embed "read-plain-ledger.sql" suffix(,)
    0};
    // Both queries return a row even for an empty table. In rows-v1
    // the first column holds only the contents of the ledger array.
    const char *sql[]={!links_in_rows?ledger:plain?simple:compact,"SELECT json_group_object(order_id,"
        "json_object('payment',payment,'kind',kind,'share',share)) FROM bank_links"};
    const char *keys[]={"ledger","bankLinks"};
    size_t count=links_in_rows?1:sizeof sql/sizeof *sql;
    for(size_t i=0;i<count;i++){
        sqlite3_stmt *rows=prepare(db,sql[i]);
        if(!rows)return 500;
        int rc;
        if(!i)PROFILE_SQL_STEP(select_ledger,db,rows,rc);
        else PROFILE_SQL_STEP(select_bank_links,db,rows,rc);
        bool ok=rc==SQLITE_ROW;
        if(!i)PROFILE_PHASE(copy_ledger,ok=ok&&save_table(state,keys[i],rows,0));
        else PROFILE_PHASE(copy_bank_links,ok=ok&&save_table(state,keys[i],rows,0));
        if(ok&&links_in_rows)ok=save_table(state,"bankChannels",rows,1);
        if(sqlite3_finalize(rows)!=SQLITE_OK||!ok)return 500;
    }
    int status;
    PROFILE_DB_PHASE(read_credit_links,db,status=read_credit_links(db,state));
    return status;
}

static int read_profiles(sqlite3 *db,json_t *state){
    json_t *names=json_array();
    if(json_object_set_new(state,"recipients",names))return 500;
    json_t *profiles=json_object();
    if(json_object_set_new(state,"profiles",profiles))return 500;
    sqlite3_stmt *st=prepare(db,"SELECT name,display FROM profiles ORDER BY name");
    if(!st)return 500;
    int rc;
    while((rc=sqlite3_step(st))==SQLITE_ROW){
        if(json_array_append_new(names,json_string(text(st,0)))||
           json_object_set_new(profiles,text(st,0),json_string(text(st,1))))break;
    }
    sqlite3_finalize(st);
    return rc==SQLITE_DONE?200:500;
}

static int read_payments(sqlite3 *db,json_t *state){
    sqlite3_stmt *st=prepare(db,
        "SELECT json_group_array(json_object('name',name,'day',day,'amount',amount,'note',note,'id',id)) "
        "FROM (SELECT name,day,amount,note,id FROM recipient_payments ORDER BY day DESC,id DESC)");
    if(!st)return 500;
    bool ok=sqlite3_step(st)==SQLITE_ROW&&save_table(state,"payments",st,0);
    sqlite3_finalize(st);
    return ok?200:500;
}

static int read_people(sqlite3 *db,json_t *state){
    int status;
    PROFILE_DB_PHASE(read_profiles,db,status=read_profiles(db,state));
    if(status==200)PROFILE_DB_PHASE(read_payments,db,status=read_payments(db,state));
    return status;
}

static int read_loads(sqlite3 *db,json_t *state,const char *recipient,int64_t only){
    sqlite3_stmt *st=prepare(db,only?
        "SELECT id,name,status,created,closed,delivered,gross,tare,charge,NULL,local_charge,tare_pending FROM loads WHERE id=?1":
        recipient?
        "SELECT id,name,status,created,closed,delivered,gross,tare,charge,NULL,local_charge,tare_pending "
        "FROM loads WHERE id IN (SELECT i.load_id FROM orders o JOIN load_items i ON i.order_id=o.id "
        "WHERE o.who<>'' AND o.who=?1)":
        "SELECT l.id,name,status,created,closed,delivered,gross,tare,charge,w.details,local_charge,tare_pending "
        "FROM loads l LEFT JOIN waybills w ON w.load_id=l.id ORDER BY l.id");
    if(!st)return 500;
    if((only&&sqlite3_bind_int64(st,1,only)!=SQLITE_OK)||
       (recipient&&sqlite3_bind_text(st,1,recipient,-1,SQLITE_STATIC)!=SQLITE_OK)){
        sqlite3_finalize(st);return 500;
    }
    json_t *loads=json_object();
    if(json_object_set_new(state,"loads",loads)){sqlite3_finalize(st);return 500;}
    int rc;
    while((rc=sqlite3_step(st))==SQLITE_ROW){
        json_t *item=json_pack("{s:I,s:s,s:s,s:s,s:s?,s:s?}",
            "id",(json_int_t)sqlite3_column_int64(st,0),"name",text(st,1),"status",text(st,2),
            "created",text(st,3),"closed",text(st,4),"delivered",text(st,5));
        if(json_object_set_new(loads,text(st,0),item))break;
        if(sqlite3_column_type(st,6)!=SQLITE_NULL){
            if(json_object_set_new(item,"gross",json_integer(sqlite3_column_int(st,6)))||
               json_object_set_new(item,"tare",sqlite3_column_int(st,11)?json_null():json_integer(sqlite3_column_int(st,7)))||
               json_object_set_new(item,"charge",json_integer(sqlite3_column_int(st,8)))||
               json_object_set_new(item,"localCharge",json_integer(sqlite3_column_int(st,10))))break;
        }
        if(sqlite3_column_type(st,9)!=SQLITE_NULL){
            json_t *bill=json_loads(text(st,9),0,NULL);
            if(json_object_set_new(item,"waybill",bill))break;
        }
    }
    sqlite3_finalize(st);
    return rc==SQLITE_DONE?200:500;
}

static json_t *receipt(sqlite3_stmt *st){
    return json_pack("{s:I,s:s}","id",(json_int_t)sqlite3_column_int64(st,0),"stamp",text(st,1));
}
static int read_arrivals(sqlite3 *db,json_t *state,bool rows){
    static const char sql[]={
#embed "read-arrivals.sql" suffix(,)
    0};
    sqlite3_stmt *st=prepare(db,sql);
    if(!st)return 500;
    bool ok=sqlite3_step(st)==SQLITE_ROW&&save_table(state,"arrivals",st,0)&&
            save_table(state,"parcelStatuses",st,1);
    // Both SQLite aggregates encode an empty object as "{}". Positive
    // hints spare the page an enumeration of every tracking number.
    if(ok&&rows&&sqlite3_column_bytes(st,0)>2)ok=!json_object_set_new(state,"hasArrivals",json_true());
    if(ok&&rows&&sqlite3_column_bytes(st,1)>2)ok=!json_object_set_new(state,"hasParcelStatuses",json_true());
    return sqlite3_finalize(st)==SQLITE_OK&&ok?200:500;
}

static sqlite3_stmt *delivery_rows(sqlite3 *db,const char *recipient,int64_t only,bool mixed){
    if(recipient){
        static const char weights[]={
#embed "report-weights.sql" suffix(,)
        0};
        sqlite3_stmt *st=prepare(db,weights);
        if(st&&sqlite3_bind_text(st,1,recipient,-1,SQLITE_STATIC)!=SQLITE_OK){
            sqlite3_finalize(st);return NULL;
        }
        return st;
    }
    static const char weights[]={
#embed "read-weights.sql" suffix(,)
        0};
    if(!only&&!mixed)return prepare(db,weights);
    // Visit items_by_load before joining purchases or inspecting returns.
    // The final ORDER BY position still breaks rounding ties within a load.
    const char *items=only?"SELECT * FROM main.load_items WHERE load_id=?1":
        "SELECT i.* FROM loads l CROSS JOIN main.load_items i ON i.load_id=l.id WHERE l.gross IS NOT NULL";
    char *sql=sqlite3_mprintf("WITH load_items AS (%s)\n%s",items,weights);
    if(!sql)return NULL;
    sqlite3_stmt *st=prepare(db,sql);
    sqlite3_free(sql);
    if(st&&only&&sqlite3_bind_int64(st,1,only)!=SQLITE_OK){sqlite3_finalize(st);return NULL;}
    return st;
}

// The caller holds a read transaction or an IMMEDIATE transaction.
static int allocate_loads(json_t *loads,json_t *by_load,json_t *delivery,json_t *estimates,const char *recipient){
    const char *key;
    json_t *members;
    json_object_foreach(by_load,key,members){
        int status=allocate_delivery(json_object_get(loads,key),members,delivery,estimates,recipient);
        if(status!=200)return status;
    }
    return 200;
}

static int read_delivery(sqlite3 *db,json_t *state,const char *recipient,int64_t only){
    json_t *membership=NULL,*estimates=NULL,*loads=json_object_get(state,"loads");
    if(!recipient&&!only){
        estimates=json_object();
        if(json_object_set_new(state,"estimatedGrams",estimates))return 500;
        // The compact response already includes the load from order_sync.
        if(!json_object_get(state,"rowFormat")){
            membership=json_object();
            if(json_object_set_new(state,"membership",membership))return 500;
        }
    }
    json_t *delivery=json_object();
    if(json_object_set_new(state,"delivery",delivery))return 500;
    bool unweighed=false;
    if(!recipient&&!membership){
        // Compact rows and scoped edits need no separate membership map.
        // Even while awaiting tare, a known gross weight must be checked.
        const char *key;
        json_t *load;
        bool weighed=false;
        json_object_foreach(loads,key,load){
            if(json_is_integer(json_object_get(load,"gross")))weighed=true;
            else unweighed=true;
            if(weighed&&unweighed)break;
        }
        if(!weighed)return 200;
    }
    sqlite3_stmt *st=delivery_rows(db,recipient,only,unweighed);
    if(!st)return 500;
    json_t *by_load=json_object(),*strings=json_object();
    if(!by_load||!strings){
        sqlite3_finalize(st);json_decref(by_load);json_decref(strings);
        return 500;
    }
    int rc;
    PROFILE_CURSOR(cursor,db,select_weights,build_weights);
    while((rc=PROFILE_NEXT(cursor,st))==SQLITE_ROW){
        const char *id=text(st,0),*key=text(st,3);
        json_t *members=json_object_get(by_load,key);
        if(!members){
            if(recipient)members=json_pack("{s:{},s:[],s:b}","weighed","owners","hasMissing",sqlite3_column_int(st,4));
            else members=json_pack("{s:{},s:[],s:{}}","weighed","owners","missing");
            if(json_object_set_new(by_load,key,members))break;
        }
        if(sqlite3_column_type(st,2)!=SQLITE_NULL){
            if(json_object_set_new(json_object_get(members,"weighed"),id,json_integer(sqlite3_column_int(st,2)))||
               json_array_append_new(json_object_get(members,"owners"),shared_string(strings,text(st,1))))break;
        }else if(sqlite3_column_type(st,4)!=SQLITE_NULL&&
                 !add_unweighed(json_object_get(members,"missing"),text(st,4),id))break;
        if(membership&&json_object_set_new(membership,id,json_integer(sqlite3_column_int64(st,3))))break;
    }
    PROFILE_CURSOR_END(cursor,db);
    sqlite3_finalize(st);
    json_decref(strings);
    int status=rc==SQLITE_DONE?200:500;
    if(status==200)PROFILE_PHASE(allocate_loads,status=allocate_loads(loads,by_load,delivery,estimates,recipient));
    json_decref(by_load);
    return status;
}

enum Snapshot { DELIVERY, STATE, ROWS };
static int snapshot(sqlite3 *db,json_t **out,enum Snapshot format,const char *recipient,int64_t only){
    bool full=format!=DELIVERY;
    sqlite3_stmt *st=prepare(db,full?
        "SELECT version,sample,EXISTS(SELECT 1 FROM market_allocations),(SELECT max(position) FROM orders),"
        " NOT EXISTS(SELECT 1 FROM pdd_refunds) AND NOT EXISTS(SELECT 1 FROM bank_markups)"
        " FROM shipment WHERE id=1":
        "SELECT version FROM shipment WHERE id=1");
    if(!st||sqlite3_step(st)!=SQLITE_ROW){sqlite3_finalize(st);return 500;}
    json_t *state=json_pack("{s:I}","version",(json_int_t)sqlite3_column_int64(st,0));
    bool markets=full&&sqlite3_column_int(st,2)!=0;
    bool rows=format==ROWS;
    // Both checks see the same transaction as the ledger. A single
    // marketplace refund or markup requires the complete joins.
    bool plain_ledger=rows&&sqlite3_column_int(st,4);
    // The last position is a cheap upper bound even after deletions.
    sqlite3_int64 last=rows?sqlite3_column_int64(st,3):0;
    if(full&&json_object_set_new(state,"sample",json_string(text(st,1)))){
        json_decref(state);state=NULL;
    }
    sqlite3_finalize(st);
    if(!state)return 500;
    int status;
    PROFILE_DB_PHASE(read_loads,db,status=read_loads(db,state,recipient,only));
    if(rows&&status==200){
        // Positions and marketplace IDs need not be in the same order.
        // Keep the metadata index leaves only for the join that needs them.
        int prior=0;
        if(last>=8192)PROFILE_DB_PHASE(check_row_cache,db,prior=check_row_cache(db,last));
        enum RowPlan plan=ALL_ROWS;
        if(last>=1024)PROFILE_DB_PHASE(check_row_tables,db,plan=row_plan(db));
        PROFILE_DB_PHASE(read_rows,db,status=read_rows(db,state,plan));
        if(prior)PROFILE_DB_PHASE(restore_row_cache,db,set_cache_size(db,MAIN_CACHE,prior));
    }
    else if(full&&status==200)PROFILE_DB_PHASE(read_orders,db,status=read_orders(db,state));
    if(status==200)PROFILE_DB_PHASE(read_delivery,db,status=read_delivery(db,state,recipient,only));
    if(only&&status==200){
        json_object_del(state,"loads");
        if(json_object_set_new(state,"deliveryLoad",json_integer(only)))status=500;
    }
    if(full&&status==200)PROFILE_DB_PHASE(read_arrivals,db,status=read_arrivals(db,state,rows));
    if(full&&status==200)PROFILE_DB_PHASE(read_people,db,status=read_people(db,state));
    if(full&&status==200)PROFILE_DB_PHASE(read_ledger,db,status=read_ledger(db,state,rows,plain_ledger));
    if(rows&&markets&&status==200){
        // Reading lines in insertion order revisits scattered leaves of
        // the allocation index. Release them before encoding the response.
        int prior=last>=32768?raise_main_cache(db,-4096):0;
        PROFILE_DB_PHASE(read_market_details,db,status=read_market_details(db,state));
        if(prior)set_cache_size(db,MAIN_CACHE,prior);
    }
    if(full&&!rows&&status==200)PROFILE_DB_PHASE(read_catalog,db,status=read_catalog(db,state,markets));
    if(status!=200){json_decref(state);return status;}
    *out=state;
    return 200;
}

static int claim_revision(sqlite3 *db,json_t *input){
    int64_t version=number(input,"version");
    if(version<1)return 422;
    sqlite3_stmt *st=prepare(db,"UPDATE shipment SET version=version+1 WHERE id=1 AND version=?");
    if(!st)return 500;
    sqlite3_bind_int64(st,1,version);
    int rc=sqlite3_step(st);
    sqlite3_finalize(st);
    return rc==SQLITE_DONE?(sqlite3_changes(db)?200:409):500;
}

static int apply_settings(sqlite3 *db,json_t *s){
    int64_t id=number(s,"id"),gross=number(s,"gross"),tare=number(s,"tare"),charge=number(s,"charge");
    const bool awaiting_tare=json_is_null(json_object_get(s,"tare"));
    if(awaiting_tare)tare=0;
    const bool split=json_object_get(s,"localCharge")!=NULL;
    int64_t local=split?number(s,"localCharge"):0;
    if(!bounded(local))return 422;
    if(json_object_get(s,"cargoCharge")){
        int64_t cargo=number(s,"cargoCharge");
        if(!split||!bounded(cargo)||json_object_get(s,"charge"))return 422;
        charge=cargo+local;
    }
    if(id<1||!bounded(gross)||!bounded(tare)||!bounded(charge)||charge<local||gross<=tare)return 422;
    // A tab with the old single-field form must not silently erase the second amount.
    sqlite3_stmt *st=prepare(db,"UPDATE loads SET gross=?,tare=?,charge=?,local_charge=?,tare_pending=? "
        "WHERE id=? AND status<>'delivered' AND (? OR local_charge=0)");
    if(!st)return 500;
    sqlite3_bind_int64(st,1,gross);sqlite3_bind_int64(st,2,tare);
    sqlite3_bind_int64(st,3,charge);sqlite3_bind_int64(st,4,local);
    sqlite3_bind_int(st,5,awaiting_tare);sqlite3_bind_int64(st,6,id);sqlite3_bind_int(st,7,split);
    int rc=sqlite3_step(st);
    sqlite3_finalize(st);
    return rc==SQLITE_DONE?(sqlite3_changes(db)?200:422):500;
}

static bool valid_name(const char *s){
    if(!s)return false;
    size_t chars=0;
    for(const unsigned char *p=(const unsigned char *)s;*p;++p){
        if(*p<32||*p==127)return false;
        if((*p&0xc0)!=0x80)++chars;
    }
    return chars<=64;
}

static int apply_orders(sqlite3 *db,json_t *changes,bool prices_only,int64_t scope){
    if(!json_is_object(changes))return 422;
    // Allow edits to other fields on legacy orders without reinterpreting their currency.
    sqlite3_stmt *st=prepare(db,"UPDATE orders SET who=?,grams=?,cost=?,currency=? WHERE id=? AND EXISTS(SELECT 1 FROM parcel_keys WHERE order_id=?5) "
        "AND (?4 IS NULL OR ?4='BYN' OR (cost=?3 AND currency=?4)) "
        "AND (?7 IS NULL OR coalesce((SELECT load_id FROM load_items WHERE order_id=?5),0)=?7) "
        "AND ((cost IS ?3 AND currency IS ?4) OR NOT EXISTS(SELECT 1 FROM bank_links b "
        "JOIN manual_items m ON m.order_id=b.order_id WHERE b.order_id=orders.id)) "
        "AND ((who=?1 AND grams IS ?2) OR (NOT ?6 AND NOT EXISTS(SELECT 1 FROM load_items i JOIN loads l ON l.id=i.load_id "
        "WHERE i.order_id=orders.id AND l.status='delivered')))");
    if(!st)return 500;
    const char *id;
    json_t *row;
    int status=200;
    json_object_foreach(changes,id,row){
        const char *who=json_string_value(json_object_get(row,"who"));
        const char *cur=json_string_value(json_object_get(row,"currency"));
        bool weighed=json_object_get(row,"grams")!=NULL,paid=json_object_get(row,"cost")!=NULL;
        int64_t grams=number(row,"grams"),cost=number(row,"cost");
        if(!valid_name(who)||(weighed&&(grams<1||!bounded(grams)))||
           (paid&&(cost<1||cost>99999999999LL||!cur||strlen(cur)!=3||
                   strspn(cur,"ABCDEFGHIJKLMNOPQRSTUVWXYZ")!=3))||
           (!paid&&json_object_get(row,"currency"))){status=422;break;}
        sqlite3_reset(st);sqlite3_clear_bindings(st);
        sqlite3_bind_text(st,1,who,-1,SQLITE_TRANSIENT);
        if(weighed)sqlite3_bind_int64(st,2,grams);
        if(paid){
            sqlite3_bind_int64(st,3,cost);
            sqlite3_bind_text(st,4,cur,-1,SQLITE_TRANSIENT);
        }
        sqlite3_bind_text(st,5,id,-1,SQLITE_TRANSIENT);
        sqlite3_bind_int(st,6,prices_only);
        if(scope>=0&&sqlite3_bind_int64(st,7,scope)!=SQLITE_OK){status=500;break;}
        if(sqlite3_step(st)!=SQLITE_DONE){status=500;break;}
        if(sqlite3_changes(db)!=1){status=422;break;}
    }
    sqlite3_finalize(st);
    return status;
}

static int finish(sqlite3 *db,int status,json_t **out){
    // A failed allocation of the reply must not commit an unacknowledged edit.
    if(status==200&&*out&&sqlite3_exec(db,"COMMIT",NULL,NULL,NULL)==SQLITE_OK)return 200;
    sqlite3_exec(db,"ROLLBACK",NULL,NULL,NULL);
    json_decref(*out);*out=NULL;
    return status==200?500:status;
}
int read_state(sqlite3 *db,json_t **out,bool rows){
    *out=NULL;
    if(sqlite3_exec(db,"BEGIN",NULL,NULL,NULL)!=SQLITE_OK)return 503;
    int status;
    PROFILE_DB_PHASE(snapshot,db,status=snapshot(db,out,rows?ROWS:STATE,NULL,0));
    return finish(db,status,out);
}

// Add the brackets directly in the final buffer. Wrapping a large
// group_concat inside SQLite would require a second full-size allocation.
static bool joined_rows(json_t *state,const char *key){
    return (!strcmp(key,"orders")||!strcmp(key,"ledger"))&&number(state,"rowFormat")==1;
}

// Only literal keys and pre-encoded tables are emitted directly.
// Serialize all other fields through Jansson.
static char *encode_tables(json_t *state,const char *const *keys){
    json_t *fields=copy_fields(state);
    if(!fields)return NULL;
    size_t extra=0;
    for(size_t i=0;keys[i];i++){
        json_t *value=json_object_get(state,keys[i]);
        if(!json_is_string(value)||json_object_del(fields,keys[i])||
           ckd_add(&extra,extra,strlen(keys[i])+(joined_rows(state,keys[i])?6:4))||
           ckd_add(&extra,extra,json_string_length(value))){
            json_decref(fields);return NULL;
        }
    }
    // Use the space needed for the bulk fields as a scratch buffer. The
    // remaining object normally fits in it. json_dumpb reports the exact
    // length even if it needs another pass for a large delivery table.
    size_t capacity=extra<1024?1024:extra,size;
    char *body=malloc(capacity);
    if(!body)goto failed;
    size_t prefix=json_dumpb(fields,body,capacity,JSON_COMPACT);
    if(!prefix||ckd_add(&size,prefix,extra)||ckd_add(&size,size,1))goto failed;
    if(size>capacity){
        char *larger=realloc(body,size);
        if(!larger)goto failed;
        body=larger;
    }
    if(prefix>capacity&&json_dumpb(fields,body,prefix,JSON_COMPACT)!=prefix)goto failed;
    json_decref(fields);
    size_t pos=prefix-1;
    for(size_t i=0;keys[i];i++){
        json_t *value=json_object_get(state,keys[i]);
        size_t key_len=strlen(keys[i]),len=json_string_length(value);
        if(pos>1)body[pos++]=',';
        body[pos++]='"';
        memcpy(body+pos,keys[i],key_len);
        pos+=key_len;
        body[pos++]='"';
        body[pos++]=':';
        bool joined=joined_rows(state,keys[i]);
        if(joined)body[pos++]='[';
        memcpy(body+pos,json_string_value(value),len);
        pos+=len;
        if(joined)body[pos++]=']';
    }
    body[pos++]='}';
    body[pos]=0;
    return body;
failed:
    json_decref(fields);
    free(body);
    return NULL;
}

char *encode_state(json_t *state){
    static const char *const standard[]={"orders","manual","ledger","arrivals","parcelStatuses","saved",
                                         "bankLinks","pdd","payments","creditLinks",NULL};
    const char *const rows[]={"orders","manual","ledger","bankChannels","arrivals","parcelStatuses","payments","creditLinks",
                              json_object_get(state,"marketDetails")?"marketDetails":NULL,NULL};
    return encode_tables(state,number(state,"rowFormat")==1?rows:standard);
}

char *encode_people(json_t *people){
    static const char *const keys[]={"payments",NULL};
    return encode_tables(people,keys);
}

char *encode_report(json_t *report){
    static const char *const keys[]={"items",NULL};
    return encode_tables(report,keys);
}

// Explicitly allowlist report fields. The internal snapshot includes tariffs.
static int report_rows(sqlite3 *db,json_t *state,const char *name,const char *display,json_t **out){
    static const char purchases[]={
#embed "report.sql" suffix(,)
    0};
    sqlite3_stmt *st=prepare(db,"SELECT coalesce(sum(amount),0) FROM recipient_payments WHERE name=?1");
    if(!st)return 500;
    if(sqlite3_bind_text(st,1,name,-1,SQLITE_STATIC)!=SQLITE_OK||sqlite3_step(st)!=SQLITE_ROW){
        sqlite3_finalize(st);return 500;
    }
    json_int_t paid=sqlite3_column_int64(st,0);
    sqlite3_finalize(st);
    st=prepare(db,purchases);
    if(!st)return 500;
    *out=json_pack("{s:s,s:I,s:{}}","name",display,"paid",paid,"loads");
    if(!*out||sqlite3_bind_text(st,1,name,-1,SQLITE_STATIC)!=SQLITE_OK){sqlite3_finalize(st);return 500;}
    json_t *loads=json_object_get(*out,"loads"),*prices=json_object_get(state,"delivery");
    sqlite3_str *items=sqlite3_str_new(db);
    sqlite3_str_appendall(items,"[");
    int rc;
    PROFILE_CURSOR(cursor,db,select_report,build_report);
    while((rc=PROFILE_NEXT(cursor,st))==SQLITE_ROW){
        // Extend SQLite's json_object before its closing brace. Text in
        // the two optional columns is already escaped by json_quote.
        const char *id=text(st,0),*item=text(st,1);
        int length=sqlite3_column_bytes(st,1);
        if(!id||!item||length<2||item[length-1]!='}')break;
        if(sqlite3_str_length(items)>1)sqlite3_str_appendall(items,",");
        sqlite3_str_append(items,item,length-1);
        json_t *price=sqlite3_column_type(st,2)==SQLITE_NULL?NULL:json_object_get(prices,id);
        if(price)sqlite3_str_appendf(items,",\"delivery\":%lld",(long long)json_integer_value(price));
        else sqlite3_str_appendall(items,",\"delivery\":null");
        sqlite3_int64 refund=sqlite3_column_int64(st,4);
        if(refund)sqlite3_str_appendf(items,",\"refund\":%lld",refund);
        if(sqlite3_column_int(st,5))sqlite3_str_appendall(items,",\"fullRefund\":true");
        if(sqlite3_column_type(st,6)!=SQLITE_NULL){
            const char *market=text(st,6);
            if(!market)break;
            sqlite3_str_appendf(items,",\"market\":%s",market);
        }
        if(sqlite3_column_type(st,7)!=SQLITE_NULL){
            const char *product=text(st,7);
            if(!product)break;
            sqlite3_str_appendf(items,",\"product\":%s",product);
        }
        if(sqlite3_column_type(st,3)==SQLITE_NULL){
            sqlite3_str_appendall(items,"}");
            continue;
        }
        const char *key=text(st,3);
        if(!key)break;
        json_t *load=json_object_get(json_object_get(state,"loads"),key);
        if(!load)break;
        sqlite3_str_appendf(items,",\"load\":%lld}",sqlite3_column_int64(st,3));
        if(!json_object_get(loads,key)&&json_object_set_new(loads,key,json_pack("{s:O,s:O,s:O,s:O}",
            "id",json_object_get(load,"id"),"name",json_object_get(load,"name"),
            "status",json_object_get(load,"status"),"closed",json_object_get(load,"closed"))))break;
    }
    PROFILE_CURSOR_END(cursor,db);
    sqlite3_finalize(st);
    sqlite3_str_appendall(items,"]");
    size_t bytes=(size_t)sqlite3_str_length(items);
    bool ok=rc==SQLITE_DONE&&sqlite3_str_errcode(items)==SQLITE_OK;
    char *body=sqlite3_str_finish(items);
    PROFILE_PHASE(copy_report_items,ok=ok&&body&&!json_object_set_new(*out,"items",copy_table(body,bytes)));
    sqlite3_free(body);
    return ok?200:500;
}

int read_recipient_report(sqlite3 *db,const char *name,const char *display,json_t **out){
    *out=NULL;
    if(sqlite3_exec(db,"BEGIN",NULL,NULL,NULL)!=SQLITE_OK)return 503;
    json_t *state=NULL;
    int status;
    PROFILE_DB_PHASE(snapshot,db,status=snapshot(db,&state,DELIVERY,name,0));
    if(status==200)PROFILE_DB_PHASE(report_rows,db,status=report_rows(db,state,name,display,out));
    json_decref(state);
    return finish(db,status,out);
}

// A manual choice from the statement consumes the same payment as automatic
// matching. The UI can allocate it, but cannot spend it twice or change its sum.
static int link_payment(sqlite3 *db,json_t *input){
    json_t *changes=json_object_get(input,"changes");
    int64_t payment=number(input,"payment");
    if(payment<=0||!json_object_size(changes))return 422;
    sqlite3_stmt *st=prepare(db,
        "WITH selected AS MATERIALIZED ("
        " SELECT o.id AS oid,j.value->>'cost' AS share,-d.byn AS price"
        " FROM bank_operations d JOIN bank_channels c USING(source)"
        " JOIN json_each(?1) j JOIN orders o ON o.id=j.key"
        " LEFT JOIN market_allocations a ON a.order_id=o.id LEFT JOIN market_lines m ON m.id=a.line"
        " WHERE d.id=?2 AND d.retail=1 AND d.fee=0 AND d.amount<0 AND d.byn<0"
        " AND c.market=coalesce(m.market,'pdd') AND o.id NOT GLOB 'mp-*'"
        " AND o.cost IS NULL AND o.cny>0 AND j.value->>'currency'='BYN'"
        " AND typeof(j.value->>'cost')='integer' AND j.value->>'cost' BETWEEN 1 AND -d.byn"
        " AND NOT EXISTS(SELECT 1 FROM bank_links WHERE payment=d.id OR order_id=o.id))"
        " INSERT INTO bank_links(order_id,payment,kind,share)"
        " SELECT oid,?2,CASE WHEN ?3=1 THEN 'exact' ELSE 'split' END,share FROM selected"
        " WHERE (SELECT sum(share) FROM selected)=price");
    if(!st)return 500;
    char *payload=json_dumps(changes,JSON_COMPACT);
    if(!payload){sqlite3_finalize(st);return 500;}
    int rc=sqlite3_bind_text(st,1,payload,-1,SQLITE_TRANSIENT);
    free(payload);
    sqlite3_bind_int64(st,2,payment);
    sqlite3_bind_int64(st,3,(int64_t)json_object_size(changes));
    if(rc==SQLITE_OK)rc=sqlite3_step(st);
    sqlite3_finalize(st);
    if(rc!=SQLITE_DONE)return 500;
    return (size_t)sqlite3_changes(db)==json_object_size(changes)?200:422;
}
int update_state(sqlite3 *db,json_t *input,json_t **out){
    *out=NULL;
    // The short reply is opt-in. The UPDATE also verifies every weight and
    // recipient against the current revision, before it can change a row.
    bool prices_only=json_is_true(json_object_get(input,"pricesOnly"));
    // A non-negative scope must match every changed order. Zero means
    // unassigned. Older clients omit the field and receive a full snapshot.
    bool scoped=json_object_get(input,"deliveryLoad")!=NULL;
    int64_t scope=number(input,"deliveryLoad");
    if(scoped&&(scope<0||prices_only))return 422;
    if((prices_only||scoped)&&(json_object_get(input,"shipment")||json_object_get(input,"payment")))return 422;
    int status;
    PROFILE_DB_PHASE(begin_update,db,status=sqlite3_exec(db,"BEGIN IMMEDIATE",NULL,NULL,NULL));
    if(status!=SQLITE_OK)return 503;
    PROFILE_DB_PHASE(claim_revision,db,status=claim_revision(db,input));
    if(status==200&&json_object_get(input,"shipment"))
        PROFILE_DB_PHASE(apply_settings,db,status=apply_settings(db,json_object_get(input,"shipment")));
    if(status==200&&json_object_get(input,"payment"))
        PROFILE_DB_PHASE(link_payment,db,status=link_payment(db,input));
    if(status==200)PROFILE_DB_PHASE(apply_orders,db,status=apply_orders(db,json_object_get(input,"changes"),prices_only,scope));
    if(status==200&&(prices_only||scope==0)){
        *out=json_pack("{s:I,s:b}","version",(json_int_t)(number(input,"version")+1),"deliveryUnchanged",1);
        if(!*out)status=500;
    }else if(status==200)PROFILE_DB_PHASE(snapshot,db,status=snapshot(db,out,DELIVERY,NULL,scoped?scope:0));
    PROFILE_DB_PHASE(finish,db,status=finish(db,status,out));
    return status;
}

static bool valid_revision(const char *revision){
    return revision&&*revision&&strspn(revision,"0123456789")==strlen(revision);
}

typedef struct {
    sqlite3_int64 amount,byn,fee;
    char day[10],posted[10];
    unsigned char source,retail;
    int copy;
} Payment;

// Equal keys share a counter. Only equality matters here, not the sort
// order of distinct keys. Compare fields explicitly to ignore padding.
static int payment_key(const Payment *a,const Payment *b){
    if(a->amount!=b->amount)return a->amount<b->amount?-1:1;
    if(a->byn!=b->byn)return a->byn<b->byn?-1:1;
    if(a->fee!=b->fee)return a->fee<b->fee?-1:1;
    if(a->source!=b->source)return a->source-b->source;
    if(a->retail!=b->retail)return a->retail-b->retail;
    int day=memcmp(a->day,b->day,sizeof a->day);
    return day?day:memcmp(a->posted,b->posted,sizeof a->posted);
}
static int payment_order(const void *left,const void *right){
    const Payment *a=*(Payment *const *)left,*b=*(Payment *const *)right;
    int key=payment_key(a,b);
    // Both pointers belong to the same array in original PDF order.
    return key?key:(a>b)-(a<b);
}
static bool rank_payments(Payment *payments,size_t count){
    Payment **order=malloc(count*sizeof *order);
    if(!order)return false;
    for(size_t i=0;i<count;i++)order[i]=payments+i;
    qsort(order,count,sizeof *order,payment_order);
    for(size_t i=0;i<count;i++){
        bool same=i&&!payment_key(order[i-1],order[i]);
        order[i]->copy=same?order[i-1]->copy+1:1;
    }
    free(order);
    return true;
}

// A partial parse must never create apparently unique matches. Encode the
// validated rows before taking the write lock, even on a first import.
int encode_rows(json_t *preview,const char *revision,StatementRows *out){
    *out=(StatementRows){0};
    if(!valid_revision(revision))return 400;
    json_t *rows=json_object_get(preview,"rows");
    size_t count=json_array_size(rows);
    if(!count||number(preview,"skipped")!=0)return 422;
    if(count>10000)return 413;
    bool shops=false;
    size_t bytes=count*sizeof(Payment);
    Payment *payments=malloc(bytes);
    if(!payments)return 500;
    for(size_t i=0;i<count;i++){
        json_t *row=json_array_get(rows,i),*day=json_object_get(row,"date"),*posted=json_object_get(row,"posted");
        Payment *p=payments+i;
        if(json_string_length(day)!=sizeof p->day||json_string_length(posted)!=sizeof p->posted){
            free(payments);return 422;
        }
        memcpy(p->day,json_string_value(day),sizeof p->day);
        memcpy(p->posted,json_string_value(posted),sizeof p->posted);
        // Same channel keys as import-bank.sql. The parser accepts USD
        // only for 1688. Unknown CNY merchants have their own channel.
        const char *market=json_string_value(json_object_get(row,"market"));
        if(json_is_true(json_object_get(row,"pdd")))p->source=1;
        else if(json_object_get(row,"usd"))p->source=4;
        else{
            shops=true;
            if(market&&!strcmp(market,"taobao"))p->source=2;
            else if(market&&!strcmp(market,"1688"))p->source=3;
            else if(market&&!strcmp(market,"dewu"))p->source=6;
            else p->source=7;
        }
        p->amount=number(row,p->source==4?"usd":"cny");
        p->byn=number(row,"byn");
        p->fee=number(row,"fee");
        p->retail=json_is_true(json_object_get(row,"retail"));
    }
    bool ok;
    PROFILE_PHASE(rank_payments,ok=rank_payments(payments,count));
    if(!ok){free(payments);return 500;}
    *out=(StatementRows){.data=payments,.bytes=bytes,.count=count,.shops=shops};
    return 200;
}

static bool write_payment(sqlite3_stmt *st,const Payment *p){
    return sqlite3_bind_text(st,1,p->day,sizeof p->day,SQLITE_STATIC)==SQLITE_OK&&
           sqlite3_bind_text(st,2,p->posted,sizeof p->posted,SQLITE_STATIC)==SQLITE_OK&&
           sqlite3_bind_int64(st,3,p->amount)==SQLITE_OK&&sqlite3_bind_int64(st,4,p->byn)==SQLITE_OK&&
           sqlite3_bind_int64(st,5,p->fee)==SQLITE_OK&&sqlite3_bind_int(st,6,p->retail)==SQLITE_OK&&
           sqlite3_bind_int(st,7,p->source)==SQLITE_OK&&sqlite3_bind_int(st,8,p->copy)==SQLITE_OK&&
           sqlite3_step(st)==SQLITE_DONE&&sqlite3_reset(st)==SQLITE_OK;
}

static int insert_payments(sqlite3 *db,const StatementRows *rows,bool legacy,int *changed){
    static const char insert[]={
#embed "insert-payment.sql" suffix(,)
    0};
    static const char reclassify[]={
#embed "reclassify-payment.sql" suffix(,)
    0};
    sqlite3_stmt *add=prepare(db,insert),*old=legacy?prepare(db,reclassify):NULL;
    const Payment *payments=rows->data;
    int added=0;
    bool ok=add&&(!legacy||old);
    for(size_t i=0;ok&&i<rows->count;i++){
        const Payment *p=payments+i;
        if(old&&p->source!=1&&p->source!=4){
            if(!write_payment(old,p)){ok=false;break;}
            if(sqlite3_changes(db)){++*changed;continue;}
        }
        if(!write_payment(add,p)){ok=false;break;}
        added+=sqlite3_changes(db);
    }
    if(sqlite3_finalize(old)!=SQLITE_OK)ok=false;
    if(sqlite3_finalize(add)!=SQLITE_OK)ok=false;
    *changed+=added;
    return ok?added:-1;
}

static bool same_import(sqlite3 *db,const ImportVersion *prior){
    unsigned int version;
    return sqlite3_file_control(db,"main",SQLITE_FCNTL_DATA_VERSION,&version)==SQLITE_OK&&version==prior->value;
}

int import_statement(sqlite3 *db,const StatementRows *rows,const char *revision,ImportVersion *prior,json_t **out,bool *unchanged){
    *out=NULL;
    if(unchanged)*unchanged=false;
    if(!valid_revision(revision))return 400;
    if(!rows||!rows->data)return 422;
    if(sqlite3_exec(db,"BEGIN IMMEDIATE",NULL,NULL,NULL)!=SQLITE_OK)return 503;
    int status=500,added=0,changed=0,priced=0;
    MatchingCache cache={0};
    sqlite3_stmt *st=prepare(db,"SELECT version FROM shipment WHERE id=1");
    if(!st||sqlite3_step(st)!=SQLITE_ROW)goto done;
    if(strcmp(text(st,0),revision)){status=409;goto done;}
    sqlite3_finalize(st);st=NULL;
    // The write lock and revision read above establish a fresh snapshot.
    // Even edits by another connection without a revision bump invalidate
    // the previous import. An unavailable data version requires a full check.
    bool imported=false;
    if(prior&&prior->valid)PROFILE_DB_PHASE(verify_import,db,imported=same_import(db,prior));
    bool legacy=false;
    if(!imported&&rows->shops){
        st=prepare(db,"SELECT 1 FROM bank_operations WHERE source IN (0,5) LIMIT 1");
        if(!st)goto done;
        int rc;
        PROFILE_DB_PHASE(check_legacy,db,rc=sqlite3_step(st));
        if(rc!=SQLITE_DONE&&rc!=SQLITE_ROW)goto done;
        legacy=rc==SQLITE_ROW;
        sqlite3_finalize(st);st=NULL;
    }
    if(!imported){
        PROFILE_DB_PHASE(bank_import,db,added=insert_payments(db,rows,legacy,&changed));
        if(added<0)goto done;
    }
    // Replaying a statement may resolve previously unmatched payments after
    // an upgrade. The final DML in bank_match updates only newly priced rows.
    PROFILE_SCRIPT_PHASE(bank_match,db,"src/reconcile.sql",bank_match,priced=match_payments(db,&cache));
    if(priced<0)goto done;
    if((changed||priced)&&
       sqlite3_exec(db,"UPDATE shipment SET version=version+1 WHERE id=1",NULL,NULL,NULL)!=SQLITE_OK)goto done;
    *out=json_pack("{s:i}","added",added);
    status=*out?200:500;
done:
    sqlite3_finalize(st);
    PROFILE_DB_PHASE(finish,db,status=finish(db,status,out));
    restore_matching_cache(db,cache);
    if(prior)prior->valid=status==200&&sqlite3_file_control(db,"main",SQLITE_FCNTL_DATA_VERSION,&prior->value)==SQLITE_OK;
    // A replay can reclassify legacy merchants or fill missing prices
    // without adding a single operation. Only acknowledge a committed no-op.
    if(status==200&&unchanged)*unchanged=!changed&&!priced;
    return status;
}

// Default to insert-only for older clients. Updates never fall back to inserts.
static const char check_order[]={
#embed "check-order.sql" suffix(,)
0};
static const char update_order[]={
#embed "update-order.sql" suffix(,)
0};
static bool field(const char *s,size_t min,size_t max){
    if(!s)return false;
    size_t n=0;
    for(const unsigned char *p=(const unsigned char *)s;*p;++p){
        if(*p<32||*p==127)return false;
        if((*p&0xc0)!=0x80)++n;
    }
    return n>=min&&n<=max;
}
static bool order_time(const char *s){
    const char *mask="0000-00-00 00:00:00";
    if(!s||strlen(s)!=19)return false;
    for(int i=0;i<19;++i){
        if(mask[i]=='0'?(s[i]<'0'||s[i]>'9'):s[i]!=mask[i])return false;
    }
    int year=atoi(s),month=atoi(s+5),day=atoi(s+8);
    const int days[]={0,31,28,31,30,31,30,31,31,30,31,30,31};
    return year>=2015&&year<=2099&&month>=1&&month<=12&&day>=1&&
        day<=days[month]+(month==2&&year%4==0)&&atoi(s+11)<24&&atoi(s+14)<60&&atoi(s+17)<60;
}
int save_manual(sqlite3 *db,json_t *input,json_t **out){
    *out=NULL;
    if(!order_time(json_string_value(json_object_get(input,"date"))))return 422;
    if(sqlite3_exec(db,"BEGIN IMMEDIATE",NULL,NULL,NULL)!=SQLITE_OK)return 503;
    int status=claim_revision(db,input);
    char batch[36];
    if(status==200)PROFILE_DB_PHASE(write_manual,db,status=write_manual(db,input,batch));
    // Check delivery allocation before committing any position.
    if(status==200)PROFILE_DB_PHASE(snapshot,db,status=snapshot(db,out,DELIVERY,NULL,0));
    if(status==200&&json_object_set_new(*out,"batch",json_string(batch)))status=500;
    return finish(db,status,out);
}
bool valid_order_source(const char *id,const char *original,const char *sku){
    const char *digits="0123456789";
    return (market_id(id)||(field(id,17,31)&&strspn(id,digits)==6&&id[6]=='-'&&strspn(id+7,digits)==strlen(id)-7))&&
        field(original,1,512)&&field(sku,0,512);
}
static bool valid_import(json_t *row,const char **v){
    for(int i=0;i<9;++i)v[i]=json_string_value(order_field(row,i));
    const char *alnum="0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
    // json_integer_value returns zero for any other type. Both must be positive.
    int64_t qty=json_integer_value(order_field(row,pdd_qty)),price=json_integer_value(order_field(row,pdd_cny));
    return order_time(v[0])&&valid_order_source(v[1],v[3],v[4])&&field(v[2],1,512)&&
        field(v[5],0,96)&&field(v[6],0,48)&&(!*v[6]||strlen(v[6])>=6)&&strspn(v[6],alnum)==strlen(v[6])&&
        (market_id(v[1])?market_photo(json_string_value(order_field(row,shop_market)),v[7]):field(v[7],3,512)&&*v[7]!='/'&&!strstr(v[7],"..")&&!strstr(v[7],"//")&&
        strspn(v[7],"0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_./-")==strlen(v[7]))&&
        valid_name(v[8])&&qty>0&&qty<=9999&&price>0&&bounded(price)&&
        json_is_true(order_field(row,pdd_paid));
}
// Store quoted IDs and dates contiguously. Offsets survive growth of the
// string buffer. Only split commercial IDs need a lookup entry.
typedef struct {
    int key,day,end;
    bool refresh,refunded,active;
} SyncRow;
typedef struct {
    SyncRow *rows;
    size_t size,capacity;
    sqlite3_str *fields;
    json_t *aliases;
} SyncBatch;

// IDs and dates are short. Check only the supplied bytes, routing any
// escape or non-ASCII text through the existing JSON encoder.
static bool plain_sync_text(const char *s,int length){
    static const unsigned char escape[128]={['"']=1,['\\']=1};
    for(int i=0;i<length;i++){
        unsigned char c=(unsigned char)s[i];
        if(c<32||c>126||escape[c])return false;
    }
    return true;
}
static bool quote_sync(sqlite3_str *out,const char *s,int length){
    if(!s)return false;
    if(plain_sync_text(s,length)){
        sqlite3_str_appendchar(out,1,'"');
        sqlite3_str_append(out,s,length);
        sqlite3_str_appendchar(out,1,'"');
    }else{
        // Legacy IDs and dates can require JSON escaping or UTF-8 validation.
        json_t *value=json_stringn(s,(size_t)length);
        char *quoted=value?json_dumps(value,JSON_COMPACT|JSON_ENCODE_ANY):NULL;
        json_decref(value);
        if(!quoted)return false;
        sqlite3_str_appendall(out,quoted);
        free(quoted);
    }
    return sqlite3_str_errcode(out)==SQLITE_OK;
}
static bool sync_row(SyncBatch *batch,sqlite3_stmt *st){
    if(batch->size==batch->capacity){
        size_t count=batch->capacity?batch->capacity*2:256,bytes;
        if(count<batch->capacity||ckd_mul(&bytes,count,sizeof(SyncRow)))return false;
        SyncRow *rows=realloc(batch->rows,bytes);
        if(!rows)return false;
        batch->rows=rows;
        batch->capacity=count;
    }
    sqlite3_str *fields=batch->fields;
    SyncRow *row=&batch->rows[batch->size];
    const char *id=text(st,0),*day=text(st,1);
    row->key=sqlite3_str_length(fields);
    if(!quote_sync(fields,id,sqlite3_column_bytes(st,0)))return false;
    row->day=sqlite3_str_length(fields);
    if(!quote_sync(fields,day,sqlite3_column_bytes(st,1)))return false;
    row->end=sqlite3_str_length(fields);
    row->active=row->refresh=sqlite3_column_int(st,2)!=0;
    row->refunded=sqlite3_column_int(st,3)!=0;
    if(row->day-row->key>37&&market_id(id)&&id[35]){
        json_t *first=json_object_getn(batch->aliases,id,35);
        if(first)batch->rows[json_integer_value(first)].active|=row->refresh;
        else if(json_object_setn_new(batch->aliases,id,35,json_integer((json_int_t)batch->size)))return false;
    }
    batch->size++;
    return true;
}
// A later box can request a refresh but cannot change the first box's
// date or refund. If the first box is missing, keep the earliest surviving
// box as the source for an alias at the end of the plan.
static void sync_aliases(SyncBatch *batch){
    const char *fields=sqlite3_str_value(batch->fields);
    for(size_t i=0;i<batch->size&&json_object_size(batch->aliases);i++){
        SyncRow *row=&batch->rows[i];
        if(row->day-row->key!=37)continue; // quoted commercial ID
        const char *id=fields+row->key+1;
        json_t *first=json_object_getn(batch->aliases,id,35);
        if(first){
            row->refresh|=batch->rows[json_integer_value(first)].active;
            json_object_deln(batch->aliases,id,35);
        }
    }
}
static void append_plan(sqlite3_str *out,const char *fields,SyncRow row,bool active){
    sqlite3_str_appendall(out,":{\"day\":");
    sqlite3_str_append(out,fields+row.day,row.end-row.day);
    sqlite3_str_appendall(out,active?",\"refresh\":true":",\"refresh\":false");
    if(row.refunded)sqlite3_str_appendall(out,",\"refunded\":true");
    sqlite3_str_appendchar(out,1,'}');
}
static json_t *pack_sync(const SyncBatch *batch){
    const char *fields=sqlite3_str_value(batch->fields);
    sqlite3_str *out=sqlite3_str_new(NULL);
    sqlite3_str_appendchar(out,1,'{');
    for(size_t i=0;i<batch->size;i++){
        SyncRow row=batch->rows[i];
        if(i)sqlite3_str_appendchar(out,1,',');
        sqlite3_str_append(out,fields+row.key,row.day-row.key);
        append_plan(out,fields,row,row.refresh);
    }
    const char *id;json_t *first;
    json_object_foreach(batch->aliases,id,first){
        SyncRow row=batch->rows[json_integer_value(first)];
        sqlite3_str_appendall(out,",\"");
        sqlite3_str_append(out,id,35);
        sqlite3_str_appendchar(out,1,'"');
        append_plan(out,fields,row,row.active);
    }
    sqlite3_str_appendchar(out,1,'}');
    int length=sqlite3_str_length(out);
    char *body=sqlite3_str_finish(out);
    if(!body)return NULL;
    json_t *result=json_stringn_nocheck(body,(size_t)length);
    sqlite3_free(body);
    return result;
}

// The extension only needs the date, refresh flag and evidence of a refund.
int read_pdd(sqlite3 *db,json_t **out){
    *out=NULL;
    static const char compact[]={
#embed "read-sync-json.sql" suffix(,)
    0};
    sqlite3_stmt *s;
    PROFILE_DB_PHASE(prepare_sync_json,db,s=prepare(db,compact));
    if(!s)return 500;
    int rc;
    PROFILE_SQL_STEP(select_sync_json,db,s,rc);
    bool boxes=rc==SQLITE_ROW&&sqlite3_column_type(s,0)==SQLITE_NULL;
    if(rc==SQLITE_ROW&&!boxes){
        const char *body=text(s,0);
        PROFILE_PHASE(copy_sync_json,*out=copy_table(body,(size_t)sqlite3_column_bytes(s,0)));
    }
    if(sqlite3_finalize(s)!=SQLITE_OK||rc!=SQLITE_ROW){
        json_decref(*out);*out=NULL;return 500;
    }
    if(!boxes)return *out?200:500;

    static const char sql[]={
#embed "read-sync.sql" suffix(,)
    0};
    PROFILE_DB_PHASE(prepare_pdd,db,s=prepare(db,sql));
    if(!s)return 500;
    SyncBatch batch={.fields=sqlite3_str_new(NULL),.aliases=json_object()};
    PROFILE_CURSOR(cursor,db,select_pdd,build_pdd);
    while((rc=PROFILE_NEXT(cursor,s))==SQLITE_ROW){
        if(!batch.aliases||!sync_row(&batch,s)){rc=SQLITE_NOMEM;break;}
    }
    PROFILE_CURSOR_END(cursor,db);
    sqlite3_finalize(s);
    if(rc==SQLITE_DONE&&batch.aliases){
        PROFILE_PHASE(sync_aliases,sync_aliases(&batch));
        PROFILE_PHASE(pack_sync,*out=pack_sync(&batch));
    }
    sqlite3_free(sqlite3_str_finish(batch.fields));
    json_decref(batch.aliases);
    free(batch.rows);
    return *out?200:500;
}

char *encode_pdd(json_t *data){
    if(!json_is_string(data))return json_is_object(data)?json_dumps(data,JSON_COMPACT):NULL;
    size_t bytes=json_string_length(data)+1;
    char *body=malloc(bytes);
    return body?memcpy(body,json_string_value(data),bytes):NULL;
}
enum { order_fields=12 };
static const char insert_detail_rows[]={
#embed "insert-details.sql" suffix(,)
0};
static const char insert_bulk_details[]={
#embed "insert-bulk-details.sql" suffix(,)
0};

// Bound strings belong to the batch. Finalize before releasing its JSON rows.
typedef struct {
    sqlite3 *db;
    sqlite3_stmt *new_refund,*new_details,*refund,*details,*translation,*localized;
    sqlite3_stmt *detail_group,*inserted,*full_order,*shipping,*price;
    int detail_count,group_size;
    MarketWrites market;
} OrderWrites;
static sqlite3_stmt *reuse(sqlite3 *db,sqlite3_stmt **slot,const char *sql){
    if(!*slot)*slot=prepare(db,sql);
    else sqlite3_reset(*slot);
    return *slot;
}
static void finish_writes(OrderWrites *writes){
    sqlite3_finalize(writes->new_refund);
    sqlite3_finalize(writes->new_details);
    sqlite3_finalize(writes->detail_group);
    sqlite3_finalize(writes->inserted);
    sqlite3_finalize(writes->full_order);
    sqlite3_finalize(writes->shipping);
    sqlite3_finalize(writes->price);
    sqlite3_finalize(writes->refund);
    sqlite3_finalize(writes->details);
    sqlite3_finalize(writes->translation);
    sqlite3_finalize(writes->localized);
    sqlite3_finalize(writes->market.line);
    sqlite3_finalize(writes->market.allocation);
}
static int insert_details(OrderWrites *writes){
    sqlite3_stmt *s=writes->detail_group;
    int rc=sqlite3_step(s);
    if(rc!=SQLITE_DONE)return rc==SQLITE_CONSTRAINT?422:500;
    if(sqlite3_changes(writes->db)!=writes->detail_count)return 500;
    writes->detail_count=0;
    // A group can have fewer detail rows than orders. Leave unused slots
    // unbound so the next execution only inserts its own IDs.
    return sqlite3_reset(s)==SQLITE_OK&&sqlite3_clear_bindings(s)==SQLITE_OK?200:500;
}
typedef struct {
    const char *val[3];
    bool refund;
    enum { NewOrder,MissingOrder,NewDetails,SameDetails,EditDetails } action;
} PddEdit;

static PddEdit pdd_edit(json_t *row){
    PddEdit edit={.action=NewOrder};
    for(int i=0;i<3;i++){
        json_t *v=order_field(row,pdd_stage+i);
        edit.val[i]=v?json_string_value(v):"";
    }
    if(edit.val[0]&&!strcmp(edit.val[0],"refunded")){
        edit.refund=true;
        edit.val[0]="";
    }
    return edit;
}

static int save_pdd(OrderWrites *writes,PddEdit edit,const char *id,bool grouped,bool *changed){
    sqlite3 *db=writes->db;
    const char **val=edit.val;
    for(int i=0;i<3;i++){
        if(!val[i]||strlen(val[i])>32||(i&&strspn(val[i],"0123456789")!=strlen(val[i])))return 422;
    }
    // Both the insert and check-order.sql establish eligibility. The
    // latter also detects purchases that are missing or cancelled.
    if(edit.action==MissingOrder)return 200;
    if(edit.refund){
        sqlite3_stmt *refund=edit.action==NewOrder?
            reuse(db,&writes->new_refund,"INSERT INTO pdd_refunds(order_id) VALUES(?)"):
            reuse(db,&writes->refund,"INSERT INTO pdd_refunds(order_id) VALUES(?) ON CONFLICT(order_id) DO NOTHING");
        if(!refund||sqlite3_bind_text(refund,1,id,-1,SQLITE_STATIC)!=SQLITE_OK)return 500;
        int rc=sqlite3_step(refund);
        if(rc!=SQLITE_DONE)return 500;
        if(sqlite3_changes(db))*changed=true;
    }
    if(edit.action==SameDetails||(!*val[0]&&!*val[1]&&!*val[2]))return 200;
    bool insert=edit.action!=EditDetails;
    sqlite3_stmt *s;
    int base=0;
    if(grouped){
        if(!writes->detail_group){
            writes->detail_group=prepare(db,writes->group_size==bulk_group?insert_bulk_details:insert_detail_rows);
            if(!writes->detail_group||sqlite3_bind_parameter_count(writes->detail_group)!=4*writes->group_size)return 500;
        }
        s=writes->detail_group;
        base=4*writes->detail_count;
    }else s=insert?
        reuse(db,&writes->new_details,"INSERT INTO pdd_details(order_id,stage,goods_id,sku_id) VALUES(?,?,?,?)"):
        reuse(db,&writes->details,"UPDATE pdd_details SET stage=coalesce(?2,stage),"
            "goods_id=coalesce(?3,goods_id),sku_id=coalesce(?4,sku_id) WHERE order_id=?1");
    if(!s||sqlite3_bind_text(s,base+1,id,-1,SQLITE_STATIC)!=SQLITE_OK)return 500;
    for(int i=0;i<3;i++){
        const char *value=insert||*val[i]?val[i]:NULL;
        if(sqlite3_bind_text(s,base+i+2,value,-1,SQLITE_STATIC)!=SQLITE_OK)return 500;
    }
    if(grouped){++writes->detail_count;return 200;}
    int rc=sqlite3_step(s);
    if(rc!=SQLITE_DONE)return rc==SQLITE_CONSTRAINT?422:500;
    if(sqlite3_changes(db))*changed=true;
    return 200;
}

static int mark_translation(OrderWrites *writes,const char *id,const char *inserted_title,const char *variant){
    // Only a new PDD row is known to contain these exact fields. Match
    // localize_new_order with SQLite's own GLOB implementation. An edit
    // can keep either old field and must always check the stored flags.
    static const char russian[]="*[А-Яа-яЁё]*";
    bool has_variant=*variant!='\0';
    if(inserted_title&&!sqlite3_strglob(russian,inserted_title)&&
       (!has_variant||!sqlite3_strglob(russian,variant)))return 200;
    // A protected variant stays protected. Otherwise the supplied value
    // was just stored and only a nonempty translation locks this field.
    sqlite3_stmt *s=reuse(writes->db,&writes->localized,
        "INSERT INTO order_localization(order_id,title_ru,variant_ru) VALUES(?1,1,?2) "
        "ON CONFLICT(order_id) DO UPDATE SET title_ru=1,variant_ru=variant_ru OR ?2 "
        "WHERE NOT title_ru OR (?2 AND NOT variant_ru)");
    if(!s||sqlite3_bind_text(s,1,id,-1,SQLITE_STATIC)!=SQLITE_OK||
       sqlite3_bind_int(s,2,has_variant)!=SQLITE_OK)return 500;
    // The trigger may have already protected every supplied field.
    return sqlite3_step(s)==SQLITE_DONE?200:500;
}

// Called inside the order transaction. Neither the translation nor its flags
// can be committed separately from a new purchase.
static int apply_translation(OrderWrites *writes,const char *id,const char *title,json_t *fields,bool replace,bool manual){
    sqlite3 *db=writes->db;
    const char *variant=json_string_value(json_object_get(fields,"variant"));
    if(!field(id,1,64)||!field(title,1,512)||!field(variant,0,512))return 422;
    if(manual){
        // Compare with the last displayed values before writing. A cleared variant
        // is intentional, while an untouched source field can still be imported.
        sqlite3_stmt *flags=prepare(db,
            "INSERT INTO order_localization(order_id,title_ru,variant_ru) "
            "SELECT id,title<>?1,variant<>?2 FROM orders WHERE id=?3 AND cny IS NOT NULL "
            "ON CONFLICT(order_id) DO UPDATE SET title_ru=title_ru OR excluded.title_ru,"
            "variant_ru=variant_ru OR excluded.variant_ru");
        if(!flags)return 500;
        sqlite3_bind_text(flags,1,title,-1,SQLITE_STATIC);
        sqlite3_bind_text(flags,2,variant,-1,SQLITE_STATIC);
        sqlite3_bind_text(flags,3,id,-1,SQLITE_STATIC);
        int rc=sqlite3_step(flags);sqlite3_finalize(flags);
        if(rc!=SQLITE_DONE)return 500;
    }
    sqlite3_stmt *s=reuse(db,&writes->translation,
        "UPDATE orders SET title=CASE WHEN NOT ?4 AND EXISTS(SELECT 1 FROM order_localization "
        "WHERE order_id=?3 AND title_ru) THEN title ELSE ?1 END,"
        "variant=CASE WHEN NOT ?4 AND EXISTS(SELECT 1 FROM order_localization "
        "WHERE order_id=?3 AND variant_ru) THEN variant ELSE ?2 END WHERE id=?3 AND cny IS NOT NULL");
    if(!s||sqlite3_bind_text(s,1,title,-1,SQLITE_STATIC)!=SQLITE_OK||
       sqlite3_bind_text(s,2,variant,-1,SQLITE_STATIC)!=SQLITE_OK||
       sqlite3_bind_text(s,3,id,-1,SQLITE_STATIC)!=SQLITE_OK||
       sqlite3_bind_int(s,4,replace||manual)!=SQLITE_OK)return 500;
    int rc=sqlite3_step(s);
    if(rc!=SQLITE_DONE||!sqlite3_changes(db))return 422;
    return manual?200:mark_translation(writes,id,NULL,variant);
}
// A batch accepts only translated fields. Manual edits and explicit replacement
// of protected text are available only in the single-purchase editor.
static int apply_translation_batch(OrderWrites *writes,json_t *items){
    json_t *ids=json_object(),*row;
    if(!ids)return 500;
    int status=200;
    size_t i;
    json_array_foreach(items,i,row){
        const char *id=json_string_value(json_object_get(row,"id"));
        const char *title=json_string_value(json_object_get(row,"title"));
        if(json_object_size(row)!=3||!id||json_object_get(ids,id)){status=422;break;}
        if(json_object_set_new(ids,id,json_true())){status=500;break;}
        status=apply_translation(writes,id,title,row,false,false);
        if(status!=200)break;
    }
    json_decref(ids);
    return status;
}
int save_translation(sqlite3 *db,json_t *in,json_t **out){
    *out=NULL;
    json_t *items=json_object_get(in,"items");
    if(items&&(!json_array_size(items)||json_object_size(in)!=2))return 422;
    if(sqlite3_exec(db,"BEGIN IMMEDIATE",NULL,NULL,NULL)!=SQLITE_OK)return 503;
    int status=claim_revision(db,in);
    OrderWrites writes={.db=db};
    if(status==200){
        if(items)status=apply_translation_batch(&writes,items);
        else status=apply_translation(&writes,json_string_value(json_object_get(in,"id")),
            json_string_value(json_object_get(in,"title")),in,json_is_true(json_object_get(in,"replaceLocalized")),
            json_is_true(json_object_get(in,"manual")));
    }
    finish_writes(&writes);
    if(status==200)*out=json_pack("{s:I}","version",(json_int_t)(number(in,"version")+1));
    return finish(db,status,out);
}

// A correction can only introduce a collision at the destination. Use the
// stored tracking numbers after all changes, including carrier-only edits.
// The parcel_tracking index finds every neighbour, even outside the batch.
static sqlite3_stmt *parcel_check(sqlite3 *db,const char *ids,const char *sql){
    sqlite3_stmt *st=prepare(db,sql);
    if(st&&ids&&sqlite3_bind_text(st,1,ids,-1,SQLITE_STATIC)!=SQLITE_OK){
        sqlite3_finalize(st);return NULL;
    }
    return st;
}
static sqlite3_stmt *load_check(sqlite3 *db,const char *ids,const char *sql){
    if(!ids)return prepare(db,sql);
    char *scoped=sqlite3_mprintf(
        "WITH parcel_keys AS (SELECT p.* FROM orders t CROSS JOIN main.parcel_keys p ON p.order_id=t.id "
        "WHERE upper(replace(trim(t.tracking),'-','')) IN ("
        "SELECT upper(replace(trim(o.tracking),'-','')) FROM json_each(?1) j CROSS JOIN orders o ON o.id=j.value)) %s",sql);
    if(!scoped)return NULL;
    sqlite3_stmt *st=parcel_check(db,ids,scoped);
    sqlite3_free(scoped);
    return st;
}

static const char insert_orders[]={
#embed "insert-orders.sql" suffix(,)
0};
static const char insert_bulk_orders[]={
#embed "insert-bulk-orders.sql" suffix(,)
0};
typedef struct {json_t *row;const char *fields[10];bool translated,changed;PddEdit details;} ImportRow;

// Most refreshes affect metadata alone. Avoid firing text triggers and
// maintaining price indexes when only the carrier or tracking changed.
enum { ShippingEdit=1,PriceEdit=2,FullEdit=3 };
typedef struct {sqlite3_int64 position;int change;} OrderEdit;
static int inspect_purchase(sqlite3_stmt *check,ImportRow *item,bool force,OrderEdit *edit){
    PddEdit *details=&item->details;
    *details=pdd_edit(item->row);
    int rc=sqlite3_step(check);
    if(rc==SQLITE_DONE)details->action=MissingOrder;
    if(rc!=SQLITE_ROW)return rc;
    edit->position=sqlite3_column_int64(check,0);
    edit->change=sqlite3_column_int(check,1);
    // The snapshot includes the old metadata. Empty fields preserve it.
    // Validation in save_pdd still applies even if the order is absent.
    details->action=sqlite3_column_type(check,2)==SQLITE_NULL?NewDetails:SameDetails;
    for(int i=0;i<3&&details->action==SameDetails;i++){
        const char *value=details->val[i];
        if(!value||!*value)continue;
        const char *old=text(check,i+2);
        if(!old)return SQLITE_NOMEM;
        if(strcmp(old,value))details->action=EditDetails;
    }
    // A forced refresh of a matching purchase must still run parcel and
    // payment checks and advance the revision, even if all fields match.
    item->changed=force;
    return sqlite3_reset(check)==SQLITE_OK?SQLITE_DONE:SQLITE_ERROR;
}

static int edit_purchase(OrderWrites *writes,ImportRow *item,OrderEdit edit){
    sqlite3_stmt *st;
    if(edit.change==FullEdit){
        st=reuse(writes->db,&writes->full_order,update_order);
        if(!st)return SQLITE_ERROR;
        for(int i=0;i<8;i++)
            if(sqlite3_bind_text(st,i+1,item->fields[i],-1,SQLITE_STATIC)!=SQLITE_OK)return SQLITE_ERROR;
        if(sqlite3_bind_int64(st,9,edit.position)!=SQLITE_OK||
           sqlite3_bind_int64(st,10,json_integer_value(order_field(item->row,pdd_qty)))!=SQLITE_OK||
           sqlite3_bind_int64(st,11,json_integer_value(order_field(item->row,pdd_cny)))!=SQLITE_OK)return SQLITE_ERROR;
    }else if(edit.change==PriceEdit){
        st=reuse(writes->db,&writes->price,"UPDATE orders SET qty=?1,cny=?2 WHERE position=?3");
        if(!st||sqlite3_bind_int64(st,1,json_integer_value(order_field(item->row,pdd_qty)))!=SQLITE_OK||
           sqlite3_bind_int64(st,2,json_integer_value(order_field(item->row,pdd_cny)))!=SQLITE_OK||
           sqlite3_bind_int64(st,3,edit.position)!=SQLITE_OK)return SQLITE_ERROR;
    }else{
        st=reuse(writes->db,&writes->shipping,
            "UPDATE orders SET carrier=coalesce(nullif(?1,''),carrier),"
            "tracking=coalesce(nullif(?2,''),tracking) WHERE position=?3");
        if(!st||sqlite3_bind_text(st,1,item->fields[5],-1,SQLITE_STATIC)!=SQLITE_OK||
           sqlite3_bind_text(st,2,item->fields[6],-1,SQLITE_STATIC)!=SQLITE_OK||
           sqlite3_bind_int64(st,3,edit.position)!=SQLITE_OK)return SQLITE_ERROR;
    }
    int rc=sqlite3_step(st);
    if(rc==SQLITE_DONE)item->changed=sqlite3_changes(writes->db)!=0;
    return rc;
}

static int insert_group(sqlite3_stmt *st,ImportRow *pending,int count,int *added){
    int rc=sqlite3_step(st);
    if(rc!=SQLITE_DONE)return rc;
    *added=sqlite3_changes(sqlite3_db_handle(st));
    if(*added==count)for(int i=0;i<count;i++)pending[i].changed=true;
    return rc;
}

// Only a partial group needs its IDs. Under BEGIN IMMEDIATE the new rows
// occupy the tail of orders, before any metadata or subsequent group runs.
// Match by ID so an existing purchase can never inherit a new one's data.
static int inserted_ids(OrderWrites *writes,ImportRow *pending,int count,sqlite3_int64 previous,int added){
    sqlite3_stmt *st=reuse(writes->db,&writes->inserted,
        "SELECT id FROM orders WHERE position>?1 ORDER BY position DESC LIMIT ?2");
    if(!st||sqlite3_bind_int64(st,1,previous)!=SQLITE_OK||sqlite3_bind_int(st,2,added)!=SQLITE_OK)return SQLITE_ERROR;
    int rc;
    while((rc=sqlite3_step(st))==SQLITE_ROW){
        const char *id=text(st,0);
        if(!id)return SQLITE_NOMEM;
        int i=0;
        while(i<count&&strcmp(pending[i].fields[1],id))++i;
        if(i==count||pending[i].changed)return SQLITE_ERROR;
        pending[i].changed=true;
        --added;
    }
    return rc==SQLITE_DONE&&added?SQLITE_ERROR:rc;
}

// Unordered IDs can touch several different index leaves per purchase.
// Give the writer room for the active leaves until COMMIT or ROLLBACK.
static int import_cache_kib(size_t rows,size_t boxes){
    if(rows<8192)return 0;
    // Hashed marketplace IDs scatter writes across the order, line,
    // allocation and metadata indexes even on a chronologically sorted list.
    if(boxes>=65536)return 32768;
    if(boxes>=32768)return 24576;
    if(boxes>=16384||rows>=65536)return 16384;
    return 8192;
}

int import_orders(sqlite3 *db,json_t *input,json_t **out){
    *out=NULL;
    json_t *rows=json_object_get(input,"rows");
    json_t *format=json_object_get(input,"rowFormat");
    const char *name=json_string_value(format);
    bool pdd=name&&!strcmp(name,"pdd-v1"),shops=name&&!strcmp(name,"market-v1");
    if(format&&!pdd&&!shops)return 422;
    int64_t version=number(input,"version");
    if(version<1||!json_array_size(rows))return 422;
    if(sqlite3_exec(db,"BEGIN IMMEDIATE",NULL,NULL,NULL)!=SQLITE_OK)return 503;
    int status=500,added=0,updated=0,skipped=0,prior_cache=0;
    MatchingCache cache={0};
    PROFILE_CALLS(valid_import);
    PROFILE_CALLS(insert_order);
    PROFILE_CALLS(insert_group);
    PROFILE_CALLS(inserted_ids);
    PROFILE_CALLS(check_order);
    PROFILE_CALLS(update_shipping);
    PROFILE_CALLS(update_price);
    PROFILE_CALLS(update_order);
    PROFILE_CALLS(market_link);
    PROFILE_CALLS(save_pdd);
    PROFILE_CALLS(insert_details);
    PROFILE_CALLS(apply_translation);
    PROFILE_CALLS(mark_translation);
    bool orders_changed=false;
    char *scope=NULL;
    OrderWrites writes={.db=db};
    enum { scope_limit=256 };
    json_t *ids=json_object(),*batch=pdd?json_incref(rows):json_array(),*touched=json_array();
    sqlite3_stmt *check=prepare(db,"SELECT version,(SELECT max(position) FROM orders) FROM shipment WHERE id=1"),
       *insert=prepare(db,"INSERT INTO orders(ordered_at,id,title,original,sku,carrier,tracking,image_path,who,variant,qty,cny)"
                          " VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING"),
       *update=prepare(db,check_order),*group=NULL;
    if(!ids||!check||!insert||!update||sqlite3_step(check)!=SQLITE_ROW)goto done;
    if(sqlite3_column_int64(check,0)!=version){status=409;goto done;}
    sqlite3_int64 previous=sqlite3_column_int64(check,1);
    sqlite3_reset(check);
    if(!batch||!touched)goto done;
    // Reading saved splits already walks the hashed indexes. Estimate the
    // budget from incoming lines, then refine it once we know the box count.
    size_t size=json_array_size(rows),boxes=0;
    bool market_first=shops||(!pdd&&json_object_get(json_array_get(rows,0),"market"));
    int initial=import_cache_kib(size,market_first?size:0);
    if(initial)prior_cache=raise_main_cache(db,-initial);
    if(!pdd){
        int expanded;
        PROFILE_DB_PHASE(market_batch,db,expanded=market_batch(db,rows,batch,shops,&boxes));
        if(expanded!=200){status=expanded;goto done;}
        size=json_array_size(batch);
        int actual=import_cache_kib(size,boxes);
        if(actual>initial){
            int prior=raise_main_cache(db,-actual);
            if(!prior_cache)prior_cache=prior;
        }
    }
    size_t i=0;
    // At the signed rowid limit SQLite can allocate positions out of order.
    // Use individual inserts if that could happen anywhere in this batch.
    bool sequential=previous<=INT64_MAX-(sqlite3_int64)size;
    // Large marketplace imports amortize four statements per group.
    // Keep the smaller programs for short batches and PDD-only uploads.
    writes.group_size=boxes>=1024?bulk_group:order_group;
    while(i<size){
        ImportRow pending[bulk_group];
        bool adding=false,force=false;
        int count=0;
        while(i<size&&count<writes.group_size){
            json_t *row=json_array_get(batch,i);
            if(pdd&&json_array_size(row)!=pdd_columns){status=422;goto done;}
            json_t *field_action=order_field(row,pdd_action);
            const char *action=field_action?json_string_value(field_action):"add";
            if(!action || (strcmp(action,"add") && strcmp(action,"update") && strcmp(action,"force"))){
                status=422;goto done;
            }
            // A correction must see all prior writes. New boxes can share
            // the orders INSERT because we still link them and apply their
            // translations in input order below, first box before siblings.
            bool add=!strcmp(action,"add");
            bool market=market_id(json_string_value(order_field(row,pdd_id)));
            if(pdd&&market){status=422;goto done;}
            if(count&&!add)break;
            ++i;
            const char **v=pending[count].fields;
            bool valid;
            PROFILE_ADD(valid_import,valid=valid_import(row,v));
            if(!valid){status=422;goto done;}
            // Never apply two instructions to a single order within one batch.
            if(json_object_get(ids,v[1])){
                if(market){status=422;goto done;}
                ++skipped;continue;
            }
            if(json_object_set_new(ids,v[1],json_true())!=0)goto done;
            json_t *translation=order_field(row,pdd_translation);
            if(translation&&(!add||!json_is_object(translation))){status=422;goto done;}
            // Marketplace boxes can inherit the first box's text. Clearing a
            // nonempty SKU also needs its original Cyrillic flag. Keep those
            // cases on the two-step path, and reject malformed translations
            // there only if INSERT did not skip a pre-existing purchase.
            const char *variant=translation?json_string_value(json_object_get(translation,"variant")):NULL;
            bool translated=!market&&variant&&(*variant||!*v[4])&&field(variant,0,512);
            v[9]=translated?variant:v[4];
            pending[count].translated=translated;
            adding=add;
            force=!strcmp(action,"force");
            pending[count].row=row;
            pending[count++].changed=false;
            if(!adding)break;
        }
        if(!count)continue;
        bool grouped=count==writes.group_size&&sequential;
        sqlite3_stmt *st=adding?insert:update;
        if(grouped){
            st=reuse(db,&group,count==bulk_group?insert_bulk_orders:insert_orders);
            if(!st||sqlite3_bind_parameter_count(st)!=count*order_fields)goto done;
        }
        for(int k=0;k<count;k++){
            json_t *row=pending[k].row;
            int base=grouped?k*order_fields:0;
            if(!grouped)sqlite3_reset(st);
            // All strings belong to batch, kept until the statements are finalized.
            int strings=adding?10:9;
            for(int j=0;j<strings;++j)
                if(sqlite3_bind_text(st,base+j+1,pending[k].fields[j],-1,SQLITE_STATIC)!=SQLITE_OK)goto done;
            if(sqlite3_bind_int64(st,base+strings+1,json_integer_value(order_field(row,pdd_qty)))!=SQLITE_OK||
               sqlite3_bind_int64(st,base+strings+2,json_integer_value(order_field(row,pdd_cny)))!=SQLITE_OK)goto done;
            if(grouped&&k+1<count)continue;
            int rc;
            if(grouped){
                int inserted=0;
                PROFILE_DB_ADD(insert_group,db,rc=insert_group(st,pending,count,&inserted));
                if(rc==SQLITE_DONE&&inserted>0&&inserted<count)
                    PROFILE_DB_ADD(inserted_ids,db,rc=inserted_ids(&writes,pending,count,previous,inserted));
            }
            else if(adding)PROFILE_DB_ADD(insert_order,db,rc=sqlite3_step(st));
            else{
                OrderEdit edit={0};
                PROFILE_DB_ADD(check_order,db,rc=inspect_purchase(st,&pending[k],force,&edit));
                if(rc==SQLITE_DONE&&edit.change==ShippingEdit)
                    PROFILE_DB_ADD(update_shipping,db,rc=edit_purchase(&writes,&pending[k],edit));
                else if(rc==SQLITE_DONE&&edit.change==PriceEdit)
                    PROFILE_DB_ADD(update_price,db,rc=edit_purchase(&writes,&pending[k],edit));
                else if(rc==SQLITE_DONE&&edit.change==FullEdit)
                    PROFILE_DB_ADD(update_order,db,rc=edit_purchase(&writes,&pending[k],edit));
            }
            if(rc==SQLITE_CONSTRAINT){status=422;goto done;}
            if(rc!=SQLITE_DONE)goto done;
            if(!grouped&&adding)pending[k].changed=sqlite3_changes(db)!=0;
        }
        json_t *links[bulk_group];
        int link_count=0;
        for(int j=0;j<count;j++){
            json_t *row=pending[j].row;
            const char *id=pending[j].fields[1];
            bool changed=pending[j].changed;
            // The metadata write below can also count as an update. Only a
            // write to orders can change a parcel's tracking or carrier.
            // Keep one extra ID to signal the bulk scan without saving the rest.
            if(changed&&json_array_size(touched)<=scope_limit&&
               json_array_append(touched,order_field(row,pdd_id)))goto done;
            if(!adding&&changed)orders_changed=true;
            json_t *translation=adding&&changed?order_field(row,pdd_translation):NULL;
            bool market=adding&&changed&&market_id(id);
            if(market)links[link_count++]=row;
            // Link a translated box before applying its text. A later
            // sibling must inherit the translated fields and their flags.
            if(link_count&&(j+1==count||(market&&translation))){
                int link_status;
                PROFILE_DB_ADD(market_link,db,link_status=market_link(db,&writes.market,links,link_count));
                if(link_status!=200){status=link_status;goto done;}
                link_count=0;
            }
            if(!adding||changed){
                int detail_status;
                PROFILE_DB_ADD(save_pdd,db,detail_status=save_pdd(&writes,adding?pdd_edit(row):pending[j].details,id,grouped,&changed));
                if(detail_status!=200){status=detail_status;goto done;}
                if(translation){
                    const char *title=pending[j].fields[2];
                    int translated;
                    if(pending[j].translated)
                        PROFILE_DB_ADD(mark_translation,db,translated=mark_translation(&writes,id,title,pending[j].fields[9]));
                    else PROFILE_DB_ADD(apply_translation,db,translated=apply_translation(&writes,id,title,translation,true,false));
                    if(translated!=200){status=translated;goto done;}
                }
            }
            if(!changed)++skipped;
            else if(adding)++added;
            else ++updated;
        }
        if(writes.detail_count){
            int detail_status;
            PROFILE_DB_ADD(insert_details,db,detail_status=insert_details(&writes));
            if(detail_status!=200){status=detail_status;goto done;}
        }
    }
    // Keep the bulk import path independent of the size of the JSON batch.
    if(json_array_size(touched)&&json_array_size(touched)<=scope_limit){
        scope=json_dumps(touched,JSON_COMPACT);
        if(!scope)goto done;
    }
    // A carrier barcode can be shared by several items. A conflicting
    // account or carrier cannot silently take ownership of an existing scan.
    if(added||orders_changed){
        static const char check_labels[]={
#embed "check-parcels.sql" suffix(,)
        0};
        sqlite3_stmt *clash=parcel_check(db,scope,check_labels);
        if(!clash)goto done;
        int rc;
        PROFILE_DB_PHASE(check_parcels,db,rc=sqlite3_step(clash));
        sqlite3_finalize(clash);
        if(rc==SQLITE_ROW){status=422;goto done;}
        if(rc!=SQLITE_DONE)goto done;
    }
    // A tracking correction must not split one physical parcel across loads.
    if(orders_changed){
        sqlite3_stmt *collision=load_check(db,scope,
            "SELECT 1 FROM load_items i JOIN parcel_keys p ON p.order_id=i.order_id "
            "WHERE (SELECT min(load_id) FROM load_items)<>(SELECT max(load_id) FROM load_items) "
            "GROUP BY p.parcel HAVING min(i.load_id)<>max(i.load_id) LIMIT 1");
        if(!collision)goto done;
        int rc;
        PROFILE_DB_PHASE(check_loads,db,rc=sqlite3_step(collision));
        sqlite3_finalize(collision);
        if(rc==SQLITE_ROW){status=422;goto done;}
        if(rc!=SQLITE_DONE)goto done;
    }
    if(added||updated){
        int matched;
        PROFILE_SCRIPT_PHASE(match_payments,db,"src/reconcile.sql",bank_match,matched=match_payments(db,&cache));
        if(matched<0||sqlite3_exec(db,"UPDATE shipment SET version=version+1 WHERE id=1",NULL,NULL,NULL)!=SQLITE_OK)goto done;
    }
    *out=json_pack("{s:i,s:i,s:i}","added",added,"updated",updated,"skipped",skipped);
    if(*out)status=200;
done:
    PROFILE_REPORT(valid_import);
    PROFILE_REPORT(insert_order);
    PROFILE_REPORT(insert_group);
    PROFILE_REPORT(inserted_ids);
    PROFILE_REPORT(check_order);
    PROFILE_REPORT(update_shipping);
    PROFILE_REPORT(update_price);
    PROFILE_REPORT(update_order);
    PROFILE_REPORT(market_link);
#ifdef CARGO_SERVER_TIMING
    profile_calls("insert_market_line",&writes.market.insert_market_line);
    profile_calls("insert_allocation",&writes.market.insert_allocation);
#endif
    PROFILE_REPORT(save_pdd);
    PROFILE_REPORT(insert_details);
    PROFILE_REPORT(apply_translation);
    PROFILE_REPORT(mark_translation);
    free(scope);
    finish_writes(&writes);
    sqlite3_finalize(check);sqlite3_finalize(insert);sqlite3_finalize(update);sqlite3_finalize(group);
    json_decref(touched);json_decref(batch);json_decref(ids);
    PROFILE_DB_PHASE(finish,db,status=finish(db,status,out));
    restore_matching_cache(db,cache);
    if(prior_cache)set_cache_size(db,MAIN_CACHE,prior_cache);
    return status;
}

// Each operation, including a rename of all assigned orders, uses the same
// revision as order edits. A repeated submission cannot add a second payment.
static bool person_name(const char *name){
    return valid_name(name)&&*name&&*name!=' '&&name[strlen(name)-1]!=' ';
}
static int apply_person(sqlite3 *db,json_t *input){
    const char *action=json_string_value(json_object_get(input,"action"));
    const char *name=json_string_value(json_object_get(input,"name"));
    if(!action||!person_name(name))return 422;
    const char *next=NULL,*day=NULL,*note=NULL,*sql;
    int64_t amount=0;
    if(!strcmp(action,"create")){
        sql="INSERT INTO recipients(name) VALUES(?1)";
    }else if(!strcmp(action,"rename")){
        next=json_string_value(json_object_get(input,"newName"));
        if(!person_name(next))return 422;
        sql="UPDATE recipients SET name=?2 WHERE name=?1";
    }else if(!strcmp(action,"remove")){
        sql="DELETE FROM recipients WHERE name=?1 AND NOT EXISTS(SELECT 1 FROM orders WHERE who<>'' AND trim(who)=?1)";
    }else if(!strcmp(action,"payment")){
        day=json_string_value(json_object_get(input,"day"));
        note=json_string_value(json_object_get(input,"note"));
        amount=number(input,"amount");
        if(!json_is_integer(json_object_get(input,"amount"))||!amount||amount>99999999999LL||amount< -99999999999LL||
           !field(note,0,160)||!day||strlen(day)!=10)return 422;
        char stamp[20];
        memcpy(stamp,day,10);
        memcpy(stamp+10," 00:00:00",10);
        if(!order_time(stamp))return 422;
        sql="INSERT INTO recipient_payments(name,day,amount,note) SELECT ?1,?2,?3,?4 "
            "WHERE ?3+(SELECT coalesce(sum(amount),0) FROM recipient_payments WHERE name=?1) BETWEEN 0 AND 9007199254740991";
    }else return 422;
    sqlite3_stmt *st=prepare(db,sql);
    if(!st)return 500;
    sqlite3_bind_text(st,1,name,-1,SQLITE_TRANSIENT);
    if(next)sqlite3_bind_text(st,2,next,-1,SQLITE_TRANSIENT);
    if(day){
        sqlite3_bind_text(st,2,day,-1,SQLITE_TRANSIENT);
        sqlite3_bind_int64(st,3,amount);
        sqlite3_bind_text(st,4,note,-1,SQLITE_TRANSIENT);
    }
    int rc=sqlite3_step(st);
    sqlite3_finalize(st);
    if(rc==SQLITE_CONSTRAINT||(rc==SQLITE_DONE&&!sqlite3_changes(db)))return 422;
    if(rc!=SQLITE_DONE)return 500;
    if(next&&strcmp(next,name)){
        st=prepare(db,"UPDATE orders SET who=?2 WHERE who<>'' AND trim(who)=?1");
        if(!st)return 500;
        sqlite3_bind_text(st,1,name,-1,SQLITE_TRANSIENT);
        sqlite3_bind_text(st,2,next,-1,SQLITE_TRANSIENT);
        rc=sqlite3_step(st);
        sqlite3_finalize(st);
        if(rc!=SQLITE_DONE)return 500;
    }
    if((next||!strcmp(action,"create"))&&json_object_get(input,"display")){
        const char *display=json_string_value(json_object_get(input,"display"));
        if(!person_name(display))return 422;
        st=prepare(db,"UPDATE profiles SET display=? WHERE name=?");
        if(!st)return 500;
        sqlite3_bind_text(st,1,display,-1,SQLITE_TRANSIENT);
        sqlite3_bind_text(st,2,next?next:name,-1,SQLITE_TRANSIENT);
        rc=sqlite3_step(st);sqlite3_finalize(st);
        if(rc!=SQLITE_DONE||!sqlite3_changes(db))return 500;
    }
    return 200;
}
int update_person(sqlite3 *db,json_t *input,json_t **out){
    *out=NULL;
    int64_t version=number(input,"version");
    if(version<1)return 422;
    if(sqlite3_exec(db,"BEGIN IMMEDIATE",NULL,NULL,NULL)!=SQLITE_OK)return 503;
    int status=claim_revision(db,input);
    if(status==200)PROFILE_DB_PHASE(apply_person,db,status=apply_person(db,input));
    if(status==200){
        *out=json_pack("{s:I}","version",(json_int_t)(version+1));
        if(!*out)status=500;
        else PROFILE_DB_PHASE(read_people,db,status=read_people(db,*out));
    }
    return finish(db,status,out);
}

// A parcel may contain several Pinduoduo orders. Select the whole track,
// but keep separate orders with no track independent of each other.
static int collect_parcels(sqlite3 *db,json_t *ids,json_t *seen){
    static const char sql[]={
#embed "load-members.sql" suffix(,)
    0};
    sqlite3_stmt *find=prepare(db,sql);
    if(!find)return 500;
    int status=500;
    json_t *v;
    size_t i;
    json_array_foreach(ids,i,v){
        const char *id=json_string_value(v);
        if(!id||!*id){status=422;goto done;}
        if(json_object_get(seen,id))continue;
        sqlite3_reset(find);
        if(sqlite3_bind_text(find,1,id,-1,SQLITE_STATIC)!=SQLITE_OK)goto done;
        int rc;
        while((rc=sqlite3_step(find))==SQLITE_ROW){
            const char *stage=text(find,1);
            if(stage&&strcmp(stage,"open")){status=422;goto done;}
            if(json_object_set_new(seen,text(find,0),json_true()))goto done;
        }
        if(rc!=SQLITE_DONE)goto done;
        if(!json_object_get(seen,id)){status=422;goto done;}
    }
    status=200;
done:
    sqlite3_finalize(find);
    return status;
}

static int write_members(sqlite3 *db,json_t *seen,int64_t target){
    sqlite3_stmt *put=prepare(db,target?
        "INSERT INTO load_items(order_id,load_id) SELECT ?1,id FROM loads WHERE id=?2 AND status='open' "
        "ON CONFLICT(order_id) DO UPDATE SET load_id=excluded.load_id":
        "DELETE FROM load_items WHERE order_id=?1");
    if(!put)return 500;
    int status=500;
    const char *id;
    json_t *v;
    json_object_foreach(seen,id,v){
        sqlite3_reset(put);
        if(sqlite3_bind_text(put,1,id,-1,SQLITE_STATIC)!=SQLITE_OK||
           (target&&sqlite3_bind_int64(put,2,target)!=SQLITE_OK))goto done;
        if(sqlite3_step(put)!=SQLITE_DONE)goto done;
        if(target&&!sqlite3_changes(db)){status=422;goto done;}
    }
    status=200;
done:
    sqlite3_finalize(put);
    return status;
}

static int move_parcels(sqlite3 *db,json_t *ids,int64_t target){
    if(!json_array_size(ids)||target<0)return 422;
    json_t *seen=json_object();
    if(!seen)return 500;
    int status;
    PROFILE_DB_PHASE(collect_parcels,db,status=collect_parcels(db,ids,seen));
    if(status==200)PROFILE_DB_PHASE(write_members,db,status=write_members(db,seen,target));
    json_decref(seen);
    return status;
}

// One reviewed 8777 invoice per load. Money in USD cents, weight in grams,
// volume in litres, density and insurance rate in hundredths. No image data.
static int save_waybill(sqlite3 *db,int64_t id,json_t *bill,const char *previous){
    static const char *fields[]={"pieces","gross","volume","density","rate","packing","total","advance",
        "discount","value","insurancePct","insurance","vat","inspection","landing"};
    const char *carrier=json_string_value(json_object_get(bill,"carrier"));
    const char *code=json_string_value(json_object_get(bill,"number"));
    const char *day=json_string_value(json_object_get(bill,"date"));
    const size_t count=sizeof fields/sizeof *fields;
    const bool ml=json_object_get(bill,"volumeMl")!=NULL,micros=json_object_get(bill,"landingMicros")!=NULL;
    if(id<1||json_object_size(bill)!=count+3+ml+micros||!carrier||strcmp(carrier,"8777")||
       !person_name(code)||strspn(code,"ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-")!=strlen(code)||
       !strpbrk(code,"0123456789")||!day||strlen(day)!=5||day[2]!='.'||
       strspn(day,"0123456789")!=2||strspn(day+3,"0123456789")!=2)return 422;
    int d=atoi(day),m=atoi(day+3);
    static const int days[]={0,31,29,31,30,31,30,31,31,30,31,30,31};
    if(m<1||m>12||d<1||d>days[m])return 422;
    for(size_t i=0;i<count;++i)if(!bounded(number(bill,fields[i])))return 422;
    // Higher-precision fields must agree with the rounded legacy amounts.
    if(ml&&(!bounded(number(bill,"volumeMl"))||(number(bill,"volumeMl")+500)/1000!=number(bill,"volume")))return 422;
    if(micros&&(!bounded(number(bill,"landingMicros"))||(number(bill,"landingMicros")+5000)/10000!=number(bill,"landing")))return 422;
    if(!number(bill,"pieces")||!number(bill,"gross")||number(bill,"insurancePct")>10000)return 422;
    sqlite3_stmt *st=prepare(db,previous?
        "UPDATE waybills SET number=?2,details=?3 WHERE load_id=?1 AND number=?4 "
        "AND EXISTS(SELECT 1 FROM loads WHERE id=?1 AND status<>'delivered')":
        "INSERT INTO waybills(load_id,carrier,number,details) SELECT id,'8777',?2,?3 "
        "FROM loads WHERE id=?1 AND status<>'delivered'");
    if(!st)return 500;
    char *payload=json_dumps(bill,JSON_COMPACT);
    if(!payload){sqlite3_finalize(st);return 500;}
    sqlite3_bind_int64(st,1,id);
    sqlite3_bind_text(st,2,code,-1,SQLITE_TRANSIENT);
    sqlite3_bind_text(st,3,payload,-1,SQLITE_TRANSIENT);
    if(previous)sqlite3_bind_text(st,4,previous,-1,SQLITE_TRANSIENT);
    int rc=sqlite3_step(st);
    sqlite3_finalize(st);
    free(payload);
    if(rc==SQLITE_CONSTRAINT||(rc==SQLITE_DONE&&!sqlite3_changes(db)))return 422;
    return rc==SQLITE_DONE?200:500;
}

static int change_load(sqlite3 *db,json_t *input,int64_t *id){
    const char *action=json_string_value(json_object_get(input,"action"));
    const char *name=json_string_value(json_object_get(input,"name"));
    json_t *ids=json_object_get(input,"orders");
    if(!action)return 422;
    bool create=!strcmp(action,"create"),rename=!strcmp(action,"rename");
    json_t *bill=json_object_get(input,"waybill");
    if(!strcmp(action,"waybill"))return save_waybill(db,*id,bill,json_string_value(json_object_get(input,"previous")));
    if(bill&&!create)return 422;
    if(!strcmp(action,"assign")){
        int status;
        PROFILE_DB_PHASE(move_parcels,db,status=move_parcels(db,ids,*id));
        return status;
    }
    if(!create&&*id<1)return 422;
    if((create||rename)&&!person_name(name))return 422;
    if(ids&&(!create||!json_is_array(ids)))return 422;
    const char *sql;
    if(create)sql="INSERT INTO loads(id,name) SELECT max(coalesce((SELECT max(id) FROM loads),0),"
                  "coalesce((SELECT last_deleted FROM load_history),0))+1,?1";
    else if(rename)sql="UPDATE loads SET name=?2 WHERE id=?1 AND status<>'delivered'";
    else if(!strcmp(action,"close"))sql="UPDATE loads SET status='closed',closed=CURRENT_TIMESTAMP "
        "WHERE id=? AND status='open' AND EXISTS(SELECT 1 FROM load_items WHERE load_id=loads.id)";
    else if(!strcmp(action,"deliver"))sql="UPDATE loads SET status='delivered',delivered=CURRENT_TIMESTAMP "
        "WHERE id=? AND status='closed'";
    else if(!strcmp(action,"reopen"))sql="UPDATE loads SET status='open',closed=NULL,delivered=NULL "
        "WHERE id=? AND status IN ('closed','delivered')";
    else if(!strcmp(action,"remove"))sql="DELETE FROM loads WHERE id=? AND status='open' "
        "AND NOT EXISTS(SELECT 1 FROM load_items WHERE load_id=loads.id)";
    else return 422;
    sqlite3_stmt *st=prepare(db,sql);
    if(!st)return 500;
    if(!create)sqlite3_bind_int64(st,1,*id);
    if(create||rename)sqlite3_bind_text(st,create?1:2,name,-1,SQLITE_TRANSIENT);
    int rc=sqlite3_step(st);
    sqlite3_finalize(st);
    if(rc==SQLITE_CONSTRAINT||(rc==SQLITE_DONE&&!sqlite3_changes(db)))return 422;
    if(rc!=SQLITE_DONE)return 500;
    if(create){
        *id=sqlite3_last_insert_rowid(db);
        if(bill){
            int status=save_waybill(db,*id,bill,NULL);
            if(status!=200)return status;
        }
        if(json_array_size(ids)){
            int status;
            PROFILE_DB_PHASE(move_parcels,db,status=move_parcels(db,ids,*id));
            return status;
        }
    }
    return 200;
}

int update_loads(sqlite3 *db,json_t *input,json_t **out){
    *out=NULL;
    if(sqlite3_exec(db,"BEGIN IMMEDIATE",NULL,NULL,NULL)!=SQLITE_OK)return 503;
    int64_t id=number(input,"id");
    int status=claim_revision(db,input);
    if(status==200)PROFILE_DB_PHASE(change_load,db,status=change_load(db,input,&id));
    if(status==200)PROFILE_DB_PHASE(snapshot,db,status=snapshot(db,out,DELIVERY,NULL,0));
    if(status==200&&json_object_set_new(*out,"loadId",json_integer(id)))status=500;
    return finish(db,status,out);
}

// Manual changes protect both the order revision and the receipt last seen.
// The scanner has its own sequence and does not advance the order revision.
// Each deletion is scoped to the authenticated workspace. Bind the same ID
// throughout the transaction. Only the final statement must affect a row.
static int remove_step(sqlite3 *db,const char *sql,json_t *id,bool required){
    sqlite3_stmt *st=prepare(db,sql);
    if(!st)return 500;
    int rc=json_is_integer(id)?sqlite3_bind_int64(st,1,json_integer_value(id)):
        sqlite3_bind_text(st,1,json_string_value(id),-1,SQLITE_TRANSIENT);
    if(rc==SQLITE_OK)rc=sqlite3_step(st);
    sqlite3_finalize(st);
    if(rc==SQLITE_CONSTRAINT||(rc==SQLITE_DONE&&required&&!sqlite3_changes(db)))return 422;
    return rc==SQLITE_DONE?200:500;
}

static int select_removal(sqlite3 *db,json_t *input,bool whole){
    const char *id=json_string_value(json_object_get(input,"id"));
    int64_t receipt=number(input,"receiptId"),count=number(input,"count");
    if(!field(id,1,64)||receipt<0||count<1||(!whole&&count!=1))return 422;
    // Scans can change without advancing the workspace revision. Check the
    // receipt and identify the physical parcel on the server, including a
    // manual batch with no tracking number. A cancelled import has no key.
    static const char sql[]={
#embed "select-removal.sql" suffix(,)
    0};
    sqlite3_stmt *st=prepare(db,sql);
    if(!st)return 500;
    if(sqlite3_bind_text(st,1,id,-1,SQLITE_STATIC)!=SQLITE_OK){sqlite3_finalize(st);return 500;}
    sqlite3_bind_int64(st,2,receipt);
    sqlite3_bind_int(st,3,whole);
    int rc=sqlite3_step(st);
    sqlite3_finalize(st);
    if(rc!=SQLITE_DONE)return 500;
    st=prepare(db,"SELECT count(*) FROM removing");
    if(!st)return 500;
    int status=sqlite3_step(st)!=SQLITE_ROW?500:sqlite3_column_int64(st,0)==count?200:409;
    sqlite3_finalize(st);
    return status;
}

static int remove_orders(sqlite3 *db,json_t *input,bool whole){
    int status;
    PROFILE_DB_PHASE(select_removal,db,status=select_removal(db,input,whole));
    if(status!=200)return status;
    static const char sql[]={
#embed "delete-orders.sql" suffix(,)
    0};
    int rc;
    PROFILE_DB_PHASE(delete_orders,db,rc=sqlite3_exec(db,sql,NULL,NULL,NULL));
    return rc==SQLITE_OK?200:500;
}

static int apply_removal(sqlite3 *db,json_t *input){
    const char *kind=json_string_value(json_object_get(input,"kind"));
    json_t *id=json_object_get(input,"id");
    if(!kind)return 422;
    if(!strcmp(kind,"item")||!strcmp(kind,"parcel")){
        int status;
        PROFILE_DB_PHASE(remove_orders,db,status=remove_orders(db,input,!strcmp(kind,"parcel")));
        return status;
    }
    if(!strcmp(kind,"person")){
        if(!person_name(json_string_value(id)))return 422;
        int status=remove_step(db,"UPDATE orders SET who='' WHERE who<>'' AND trim(who)=?1",id,false);
        if(status!=200)return status;
        if(json_is_true(json_object_get(input,"removePayments"))){
            status=remove_step(db,"DELETE FROM recipient_payments WHERE name=?1",id,false);
            if(status!=200)return status;
        }
        return remove_step(db,"DELETE FROM recipients WHERE name=?1",id,true);
    }
    if(number(input,"id")<1)return 422;
    if(!strcmp(kind,"load")){
        int status=remove_step(db,"DELETE FROM load_items WHERE load_id=?1",id,false);
        if(status!=200)return status;
        return remove_step(db,"DELETE FROM loads WHERE id=?1",id,true);
    }
    if(!strcmp(kind,"payment")){
        return remove_step(db,"DELETE FROM recipient_payments WHERE id=?1 AND "
            "(SELECT coalesce(sum(p.amount),0) FROM recipient_payments p "
            "WHERE p.name=recipient_payments.name AND p.id<>?1) BETWEEN 0 AND 9007199254740991",id,true);
    }
    if(!strcmp(kind,"bank")){
        // A price edited after reconciliation no longer belongs to the charge.
        int status=remove_step(db,"UPDATE orders SET cost=NULL,currency=NULL FROM bank_links b "
            "WHERE b.payment=?1 AND b.order_id=orders.id AND b.share=orders.cost AND orders.currency='BYN'",id,false);
        if(status==200)status=remove_step(db,"DELETE FROM bank_links WHERE payment=?1",id,false);
        if(status!=200)return status;
        return remove_step(db,"DELETE FROM bank_operations WHERE id=?1",id,true);
    }
    return 422;
}

int remove_record(sqlite3 *db,json_t *input,json_t **out){
    *out=NULL;
    if(!json_is_true(json_object_get(input,"confirm")))return 422;
    if(sqlite3_exec(db,"BEGIN IMMEDIATE",NULL,NULL,NULL)!=SQLITE_OK)return 503;
    int status=claim_revision(db,input);
    if(status==200)PROFILE_DB_PHASE(apply_removal,db,status=apply_removal(db,input));
    if(status==200){
        *out=json_pack("{s:I}","version",(json_int_t)(number(input,"version")+1));
        if(!*out)status=500;
    }
    return finish(db,status,out);
}

static int write_shares(sqlite3 *db,int64_t credit,int64_t left,json_t *parts,json_t *prior){
    int status=200;
    // A final refund may differ from the debit due to exchange rates.
    // A partial refund may consume at most the outstanding goods price.
    sqlite3_stmt *st=prepare(db,"INSERT INTO bank_credit_links(credit,order_id,share,full_refund) "
        "SELECT ?1,o.id,?3,?4 FROM orders o JOIN parcel_keys p ON p.order_id=o.id WHERE o.id=?2 "
        "AND (?5 OR (NOT EXISTS(SELECT 1 FROM bank_links b JOIN automatic_bank_refunds f ON f.payment=b.payment WHERE b.order_id=?2 AND f.credit<>?1) "
        "AND NOT EXISTS(SELECT 1 FROM bank_credit_links WHERE order_id=?2 AND full_refund=1))) "
        "AND (?4 OR o.currency IS NOT 'BYN' OR ?3<=o.cost-coalesce("
        "(SELECT sum(share) FROM bank_credit_links WHERE order_id=?2 AND full_refund=0),0))");
    if(!st)return 500;
    sqlite3_bind_int64(st,1,credit);
    size_t i;
    json_t *part;
    json_array_foreach(parts,i,part){
        const char *id=json_string_value(json_object_get(part,"id"));
        int64_t share=number(part,"share");
        json_t *full=json_object_get(part,"full");
        if(!field(id,1,64)||share<1||share>left||!json_is_boolean(full)){status=422;break;}
        sqlite3_bind_text(st,2,id,-1,SQLITE_STATIC);
        sqlite3_bind_int64(st,3,share);
        sqlite3_bind_int(st,4,json_is_true(full));
        sqlite3_bind_int(st,5,json_object_get(prior,id)!=NULL);
        int rc=sqlite3_step(st);
        if(rc!=SQLITE_DONE){status=rc==SQLITE_CONSTRAINT?422:500;break;}
        if(sqlite3_changes(db)!=1){status=422;break;}
        left-=share;
        sqlite3_reset(st);
    }
    sqlite3_finalize(st);
    return status;
}

// One revision replaces all shares of this credit or none of them. Neither
// the original debit nor the recipient's payments are part of this edit.
static int replace_credit_links(sqlite3 *db,json_t *input){
    const int64_t credit=number(input,"credit");
    json_t *parts=json_object_get(input,"items");
    if(credit<1||!json_is_array(parts))return 422;
    // Narrow the candidate debits by the indexed amount and day first.
    // The view still decides whether any one of them is an automatic match.
    sqlite3_stmt *st=prepare(db,"SELECT byn FROM bank_operations c WHERE id=?1 AND byn>0 AND amount>0 "
        "AND NOT EXISTS(SELECT 1 FROM bank_operations d CROSS JOIN automatic_bank_refunds f ON f.payment=d.id "
        "WHERE f.credit=c.id AND d.source=1 AND d.amount=-c.amount AND d.day<=c.day)");
    if(!st)return 500;
    sqlite3_bind_int64(st,1,credit);
    int rc;
    PROFILE_DB_PHASE(check_credit,db,rc=sqlite3_step(st));
    int64_t left=rc==SQLITE_ROW?sqlite3_column_int64(st,0):0;
    sqlite3_finalize(st);
    if(rc!=SQLITE_ROW)return rc==SQLITE_DONE?422:500;
    // Keep track of earlier shares. A later final credit blocks new links
    // but must not prevent corrections to an existing partial refund.
    st=prepare(db,"DELETE FROM bank_credit_links WHERE credit=?1 RETURNING order_id");
    if(!st)return 500;
    sqlite3_bind_int64(st,1,credit);
    json_t *prior=json_object();
    if(!prior){sqlite3_finalize(st);return 500;}
    while((rc=sqlite3_step(st))==SQLITE_ROW)
        if(json_object_set_new(prior,text(st,0),json_true()))break;
    sqlite3_finalize(st);
    if(rc!=SQLITE_DONE){json_decref(prior);return 500;}
    int status;
    PROFILE_DB_PHASE(write_shares,db,status=write_shares(db,credit,left,parts,prior));
    json_decref(prior);
    return status;
}

int allocate_refund(sqlite3 *db,json_t *input,json_t **out){
    *out=NULL;
    if(sqlite3_exec(db,"BEGIN IMMEDIATE",NULL,NULL,NULL)!=SQLITE_OK)return 503;
    int status=claim_revision(db,input);
    if(status==200)PROFILE_DB_PHASE(replace_credit_links,db,status=replace_credit_links(db,input));
    if(status==200)*out=json_pack("{s:I}","version",(json_int_t)(number(input,"version")+1));
    return finish(db,status,out);
}

int update_parcel(sqlite3 *db,json_t *input,json_t **out){
    *out=NULL;
    const char *order=json_string_value(json_object_get(input,"order"));
    const char *value=json_string_value(json_object_get(input,"status"));
    int64_t seen=number(input,"receiptId");
    if(!field(order,1,63)||!field(value,1,16)||seen<0)return 422;
    if(sqlite3_exec(db,"BEGIN IMMEDIATE",NULL,NULL,NULL)!=SQLITE_OK)return 503;
    int status=claim_revision(db,input);
    if(status!=200)return finish(db,status,out);
    status=500;
    sqlite3_stmt *st=prepare(db,"SELECT parcel,r.id FROM parcel_keys p LEFT JOIN parcel_arrivals r "
        "ON r.tracking=p.parcel WHERE p.order_id=? AND p.order_id NOT IN (SELECT order_id FROM pdd_refunds) "
        "AND NOT EXISTS(SELECT 1 FROM bank_credit_links WHERE order_id=p.order_id AND full_refund=1)");
    if(!st)goto done;
    sqlite3_bind_text(st,1,order,-1,SQLITE_TRANSIENT);
    int rc;
    PROFILE_DB_PHASE(locate_parcel,db,rc=sqlite3_step(st));
    if(rc==SQLITE_DONE){status=422;goto done;}
    if(rc!=SQLITE_ROW)goto done;
    if(sqlite3_column_int64(st,1)!=seen){status=409;goto done;}
    char key[65];
    if(sqlite3_column_bytes(st,0)>64){status=422;goto done;}
    strcpy(key,text(st,0));
    sqlite3_finalize(st);
    st=prepare(db,"INSERT INTO parcel_statuses(tracking,status) VALUES(?,?) "
                  "ON CONFLICT(tracking) DO UPDATE SET status=excluded.status");
    if(!st)goto done;
    sqlite3_bind_text(st,1,key,-1,SQLITE_TRANSIENT);
    sqlite3_bind_text(st,2,value,-1,SQLITE_TRANSIENT);
    rc=sqlite3_step(st);
    if(rc==SQLITE_CONSTRAINT){status=422;goto done;}
    if(rc!=SQLITE_DONE)goto done;
    bool reset=!strcmp(value,"waiting")||!strcmp(value,"transit");
    bool received=!strcmp(value,"arrived")||!strcmp(value,"delivered");
    if(reset||received){
        sqlite3_finalize(st);
        st=prepare(db,reset?"DELETE FROM parcel_arrivals WHERE tracking=?":
                   "INSERT INTO parcel_arrivals(tracking) VALUES(?) ON CONFLICT(tracking) DO NOTHING");
        if(!st)goto done;
        sqlite3_bind_text(st,1,key,-1,SQLITE_TRANSIENT);
        if(sqlite3_step(st)!=SQLITE_DONE)goto done;
    }
    sqlite3_finalize(st);
    st=prepare(db,"SELECT id,stamp FROM parcel_arrivals WHERE tracking=?");
    if(!st)goto done;
    sqlite3_bind_text(st,1,key,-1,SQLITE_TRANSIENT);
    rc=sqlite3_step(st);
    if(rc!=SQLITE_ROW&&rc!=SQLITE_DONE)goto done;
    *out=json_pack("{s:I,s:s,s:o}","version",(json_int_t)(number(input,"version")+1),"status",value,
                   "receipt",rc==SQLITE_ROW?receipt(st):json_null());
    if(*out)status=200;
done:
    sqlite3_finalize(st);
    return finish(db,status,out);
}

// Scanning on a phone does not invalidate an unrelated price/weight edit.
// Match and check for a re-scan inside one write transaction.
int scan_arrival(sqlite3 *db,json_t *input,json_t **out){
    *out=NULL;
    const char *action=json_string_value(json_object_get(input,"action"));
    const char *track=json_string_value(json_object_get(input,"tracking"));
    if(!action||!track||!*track||strlen(track)>64||strspn(track,"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ")!=strlen(track))return 422;
    bool undo=!strcmp(action,"undo");
    if((!undo&&strcmp(action,"arrive"))||(undo&&number(input,"id")<1))return 422;
    if(sqlite3_exec(db,"BEGIN IMMEDIATE",NULL,NULL,NULL)!=SQLITE_OK)return 503;
    int status=500;
    static const char scan[]={
#embed "read-scan.sql" suffix(,)
        0};
    sqlite3_stmt *st=prepare(db,scan);
    if(!st)goto done;
    sqlite3_bind_text(st,1,track,-1,SQLITE_TRANSIENT);
    int lookup;
    PROFILE_DB_PHASE(find_parcel,db,lookup=sqlite3_step(st));
    if(lookup!=SQLITE_ROW)goto done;
    if(text(st,1)&&sqlite3_column_type(st,0)!=SQLITE_NULL){
        *out=json_pack("{s:s,s:s}","kind","inactive","status",text(st,1));
        status=undo?409:200;
        goto done;
    }
    if(!sqlite3_column_int(st,0)){
        const char *kind=sqlite3_column_type(st,0)==SQLITE_NULL?"missing":"delivered";
        *out=json_pack("{s:s}","kind",kind);
        status=undo?409:200;
        goto done;
    }
    sqlite3_finalize(st);
    if(undo){
        st=prepare(db,"DELETE FROM parcel_arrivals WHERE tracking=? AND id=?");
        if(!st)goto done;
        sqlite3_bind_text(st,1,track,-1,SQLITE_TRANSIENT);
        sqlite3_bind_int64(st,2,number(input,"id"));
        if(sqlite3_step(st)!=SQLITE_DONE)goto done;
        if(!sqlite3_changes(db)){status=409;goto done;}
        *out=json_pack("{s:s}","kind","undone");
    }else{
        st=prepare(db,"SELECT id,stamp FROM parcel_arrivals WHERE tracking=?");
        if(!st)goto done;
        sqlite3_bind_text(st,1,track,-1,SQLITE_TRANSIENT);
        int rc=sqlite3_step(st);
        if(rc==SQLITE_DONE){
            sqlite3_finalize(st);
            st=prepare(db,"INSERT INTO parcel_arrivals(tracking) VALUES(?) RETURNING id,stamp");
            if(!st)goto done;
            sqlite3_bind_text(st,1,track,-1,SQLITE_TRANSIENT);
            if(sqlite3_step(st)!=SQLITE_ROW)goto done;
        }else if(rc!=SQLITE_ROW)goto done;
        *out=json_pack("{s:s,s:o}","kind",rc==SQLITE_ROW?"repeat":"new","receipt",receipt(st));
        if(sqlite3_step(st)!=SQLITE_DONE)goto done;
    }
    status=*out?200:500;
done:
    sqlite3_finalize(st);
    return finish(db,status,out);
}
