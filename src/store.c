#include "accounts.h"
#include "cargo.h"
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
static void split_estimates(json_t *unweighed,int64_t grams,int64_t remaining,json_t *delivery,json_t *estimates){
    const char *parcel;
    json_t *items;
    size_t index=0;
    json_object_foreach(unweighed,parcel,items){
        const int64_t share=even_share(remaining,json_object_size(unweighed),index++);
        const double weight=(double)grams/(double)json_object_size(unweighed)/(double)json_array_size(items);
        size_t i;
        json_t *id;
        json_array_foreach(items,i,id){
            json_object_set_new(estimates,json_string_value(id),json_real(weight));
            json_object_set_new(delivery,json_string_value(id),
                                json_integer(even_share(share,json_array_size(items),i)));
        }
    }
}

static int allocate_delivery(json_t *shipment,json_t *load,json_t *delivery,json_t *estimates){
    if(!json_is_integer(json_object_get(shipment,"gross")))return 200;
    const bool awaiting_tare=json_is_null(json_object_get(shipment,"tare"));
    int32_t gross=(int32_t)number(shipment,"gross");
    int32_t tare=awaiting_tare?0:(int32_t)number(shipment,"tare");
    int32_t charge=(int32_t)number(shipment,"charge");
    json_t *saved=json_object_get(load,"weighed"),*missing=json_object_get(load,"missing");
    const char *id,*who;
    json_t *row,*group;
    int64_t used=0;
    json_object_foreach(saved,id,row){
        used+=number(row,"grams");
        if(used>gross-tare)return 422;
    }
    // Even before pricing, weighed goods cannot exceed the gross weight.
    if(awaiting_tare)return 200;
    const bool estimating=used<gross-tare&&json_object_size(missing)>0;
    // With estimates, round the measured subtotal once, then split the exact
    // balance. Keep the existing per-recipient rounding for weighed loads.
    int64_t remaining=charge;
    json_t *groups=json_object();
    int status=200;
    json_object_foreach(saved,id,row){
        who=estimating?"":json_string_value(json_object_get(row,"who"));
        if(!estimating&&!*who){
            json_object_set_new(delivery,id,json_integer(cargo_delivery(charge,gross,tare,(int32_t)number(row,"grams"))));
            continue;
        }
        group=json_object_get(groups,who);
        if(!group){
            group=json_array();
            json_object_set_new(groups,who,group);
        }
        json_array_append_new(group,json_string(id));
    }
    json_object_foreach(groups,who,group){
        size_t n=json_array_size(group);
        int32_t *weights=calloc(n,sizeof(*weights)), *parts=calloc(n,sizeof(*parts));
        if(!weights||!parts){free(weights);free(parts);status=500;goto done;}
        int32_t total=0;
        for(size_t i=0;i<n;++i){
            id=json_string_value(json_array_get(group,i));
            weights[i]=(int32_t)number(json_object_get(saved,id),"grams");
            total+=weights[i];
        }
        int32_t cost=(int32_t)cargo_delivery(charge,gross,tare,total);
        remaining-=cost;
        if(!cargo_allocate(cost,weights,(int32_t)n,parts))status=500;
        for(size_t i=0;i<n&&status==200;++i){
            id=json_string_value(json_array_get(group,i));
            json_object_set_new(delivery,id,json_integer(parts[i]));
        }
        free(weights);free(parts);
        if(status!=200)goto done;
    }
    if(estimating)split_estimates(missing,gross-tare-used,remaining,delivery,estimates);
done:
    json_decref(groups);
    return status;
}

// Embedded SQL programs run under a single writer.
static const unsigned char store_schema[]={
#embed "recipients.sql" suffix(,)
#embed "bank.sql" suffix(,)
#embed "loads.sql" suffix(,)
#embed "arrivals.sql" suffix(,)
0};
static const unsigned char workspace_schema[]={
#embed "workspace.sql" suffix(,)
0};
static const char market_views[]={
#embed "market-views.sql" suffix(,)
0};
static const char bank_import[]={
#embed "import-bank.sql" suffix(,)
0};
static const char bank_match[]={
#embed "reconcile.sql" suffix(,)
0};
static bool has_column(sqlite3 *db,const char *table,const char *column){
    return sqlite3_table_column_metadata(db,"main",table,column,NULL,NULL,NULL,NULL,NULL)==SQLITE_OK;
}
static bool init_workspace(sqlite3 *db){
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
    if(sqlite3_exec(db,(const char *)store_schema,NULL,NULL,NULL)!=SQLITE_OK)goto fail;
    bool old_flags=has_column(db,"order_localization","type_ru");
    if((legacy||old_flags)&&sqlite3_exec(db,"DROP VIEW IF EXISTS pdd_sync",NULL,NULL,NULL)!=SQLITE_OK)goto fail;
    if(old_flags&&sqlite3_exec(db,
        "DROP TRIGGER IF EXISTS localize_new_order;"
        "ALTER TABLE order_localization DROP COLUMN type_ru;",NULL,NULL,NULL)!=SQLITE_OK)goto fail;
    // SQLite cannot extend the market CHECK in place. Move the parent and
    // both children together, with FKs enabled, inside the workspace transaction.
    bool migrate=version<4&&has_column(db,"market_lines","market");
    bool omissions=migrate&&has_column(db,"market_omissions","line");
    if(migrate&&sqlite3_exec(db,
        "DROP VIEW IF EXISTS market_parcels; DROP TRIGGER IF EXISTS inherit_market_line;"
        "ALTER TABLE market_allocations RENAME TO old_allocations;"
        "ALTER TABLE market_lines RENAME TO old_lines;",NULL,NULL,NULL)!=SQLITE_OK)goto fail;
    if(omissions&&sqlite3_exec(db,"ALTER TABLE market_omissions RENAME TO old_omissions;",NULL,NULL,NULL)!=SQLITE_OK)goto fail;
    if(sqlite3_exec(db,(const char *)workspace_schema,NULL,NULL,NULL)!=SQLITE_OK)goto fail;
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
    if(sqlite3_exec(db,market_views,NULL,NULL,NULL)!=SQLITE_OK)goto fail;
    // Before per-field flags, a saved type identified an accepted translation,
    // including Latin brand names identical to the original. Leave old text intact.
    if(legacy&&sqlite3_exec(db,"UPDATE order_localization SET title_ru=1,"
        "variant_ru=(SELECT variant<>'' FROM orders WHERE id=order_id) "
        "WHERE order_id IN (SELECT order_id FROM pdd_details WHERE product_type<>'')",NULL,NULL,NULL)!=SQLITE_OK)goto fail;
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
        if(sqlite3_exec(db,bank_match,NULL,NULL,NULL)!=SQLITE_OK)goto fail;
        if(sqlite3_changes(db)&&sqlite3_exec(db,"UPDATE shipment SET version=version+1 WHERE id=1",NULL,NULL,NULL)!=SQLITE_OK)goto fail;
    }
    if(version<5&&sqlite3_exec(db,"PRAGMA user_version=5",NULL,NULL,NULL)!=SQLITE_OK)goto fail;
    if(sqlite3_exec(db,"COMMIT",NULL,NULL,NULL)==SQLITE_OK)return true;
fail:
    sqlite3_exec(db,"ROLLBACK",NULL,NULL,NULL);return false;
}
int init_store(sqlite3 *db){
    if(sqlite3_exec(db,"PRAGMA foreign_keys=ON",NULL,NULL,NULL)!=SQLITE_OK)return 500;
    if(!has_column(db,"bank_markups","base_cny")&&
       sqlite3_exec(db,"DROP VIEW IF EXISTS bank_refunds",NULL,NULL,NULL)!=SQLITE_OK)return 500;
    if(!init_workspace(db))return 500;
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
static int read_ledger(sqlite3 *db,json_t *state){
    sqlite3_stmt *st=prepare(db,"SELECT id,day,posted,amount,byn,fee,retail,source=1,f.payment,m.base_cny,market,unit "
                                "FROM bank_operations JOIN bank_channels USING(source) LEFT JOIN automatic_bank_refunds f ON f.credit=id "
                                "LEFT JOIN bank_markups m ON m.payment=id ORDER BY day,id");
    if(!st)return 500;
    json_t *rows=json_array(),*links=json_object();
    json_object_set_new(state,"ledger",rows);
    json_object_set_new(state,"bankLinks",links);
    int rc;
    while((rc=sqlite3_step(st))==SQLITE_ROW){
        json_t *row=json_pack("{s:I,s:s,s:s,s:I,s:I,s:I,s:b,s:b}",
          "id",(json_int_t)sqlite3_column_int64(st,0),"date",text(st,1),"posted",text(st,2),
          !strcmp(text(st,11),"USD")?"usd":"cny",(json_int_t)sqlite3_column_int64(st,3),"byn",(json_int_t)sqlite3_column_int64(st,4),
          "fee",(json_int_t)sqlite3_column_int64(st,5),"retail",sqlite3_column_int(st,6),"pdd",sqlite3_column_int(st,7));
        if(*text(st,10))json_object_set_new(row,"market",json_string(text(st,10)));
        if(sqlite3_column_type(st,8)!=SQLITE_NULL)
            json_object_set_new(row,"refundOf",json_integer(sqlite3_column_int64(st,8)));
        if(sqlite3_column_type(st,9)!=SQLITE_NULL)
            json_object_set_new(row,"baseCny",json_integer(sqlite3_column_int64(st,9)));
        json_array_append_new(rows,row);
    }
    sqlite3_finalize(st);
    if(rc!=SQLITE_DONE)return 500;
    json_t *returns=json_object();
    json_object_set_new(state,"creditLinks",returns);
    st=prepare(db,"SELECT order_id,credit,share,full_refund FROM bank_credit_links ORDER BY credit");
    if(!st)return 500;
    while((rc=sqlite3_step(st))==SQLITE_ROW){
        const char *id=text(st,0);
        json_t *entries=json_object_get(returns,id);
        if(!entries){entries=json_array();json_object_set_new(returns,id,entries);}
        json_array_append_new(entries,json_pack("{s:I,s:I,s:b}","credit",(json_int_t)sqlite3_column_int64(st,1),
            "share",(json_int_t)sqlite3_column_int64(st,2),"full",sqlite3_column_int(st,3)));
    }
    sqlite3_finalize(st);
    if(rc!=SQLITE_DONE)return 500;
    st=prepare(db,"SELECT order_id,payment,kind,share FROM bank_links");
    if(!st)return 500;
    while((rc=sqlite3_step(st))==SQLITE_ROW){
        json_object_set_new(links,text(st,0),json_pack("{s:I,s:s,s:I}","payment",
            (json_int_t)sqlite3_column_int64(st,1),"kind",text(st,2),"share",(json_int_t)sqlite3_column_int64(st,3)));
    }
    sqlite3_finalize(st);
    return rc==SQLITE_DONE?200:500;
}

static int read_people(sqlite3 *db,json_t *state){
    json_t *names=json_array(),*payments=json_array();
    json_object_set_new(state,"recipients",names);
    json_object_set_new(state,"payments",payments);
    json_t *profiles=json_object();
    json_object_set_new(state,"profiles",profiles);
    sqlite3_stmt *st=prepare(db,"SELECT name,display FROM profiles ORDER BY name");
    if(!st)return 500;
    int rc;
    while((rc=sqlite3_step(st))==SQLITE_ROW){
        json_array_append_new(names,json_string(text(st,0)));
        json_object_set_new(profiles,text(st,0),json_string(text(st,1)));
    }
    sqlite3_finalize(st);
    if(rc!=SQLITE_DONE)return 500;
    st=prepare(db,"SELECT name,day,amount,note,id FROM recipient_payments ORDER BY day DESC,id DESC");
    if(!st)return 500;
    while((rc=sqlite3_step(st))==SQLITE_ROW)
        json_array_append_new(payments,json_pack("{s:s,s:s,s:I,s:s,s:I}","name",text(st,0),"day",text(st,1),
          "amount",(json_int_t)sqlite3_column_int64(st,2),"note",text(st,3),"id",(json_int_t)sqlite3_column_int64(st,4)));
    sqlite3_finalize(st);
    return rc==SQLITE_DONE?200:500;
}

static int read_loads(sqlite3 *db,json_t *state){
    sqlite3_stmt *st=prepare(db,"SELECT l.id,name,status,created,closed,delivered,gross,tare,charge,w.details,local_charge,tare_pending "
        "FROM loads l LEFT JOIN waybills w ON w.load_id=l.id ORDER BY l.id");
    if(!st)return 500;
    json_t *loads=json_object();
    json_object_set_new(state,"loads",loads);
    int rc;
    while((rc=sqlite3_step(st))==SQLITE_ROW){
        json_t *item=json_pack("{s:I,s:s,s:s,s:s,s:s?,s:s?}",
            "id",(json_int_t)sqlite3_column_int64(st,0),"name",text(st,1),"status",text(st,2),
            "created",text(st,3),"closed",text(st,4),"delivered",text(st,5));
        if(sqlite3_column_type(st,6)!=SQLITE_NULL){
            json_object_set_new(item,"gross",json_integer(sqlite3_column_int(st,6)));
            json_object_set_new(item,"tare",sqlite3_column_int(st,11)?json_null():json_integer(sqlite3_column_int(st,7)));
            json_object_set_new(item,"charge",json_integer(sqlite3_column_int(st,8)));
            json_object_set_new(item,"localCharge",json_integer(sqlite3_column_int(st,10)));
        }
        if(sqlite3_column_type(st,9)!=SQLITE_NULL){
            json_t *bill=json_loads(text(st,9),0,NULL);
            if(!bill){json_decref(item);sqlite3_finalize(st);return 500;}
            json_object_set_new(item,"waybill",bill);
        }
        json_object_set_new(loads,text(st,0),item);
    }
    sqlite3_finalize(st);
    return rc==SQLITE_DONE?200:500;
}

static json_t *receipt(sqlite3_stmt *st){
    return json_pack("{s:I,s:s}","id",(json_int_t)sqlite3_column_int64(st,0),"stamp",text(st,1));
}
static int read_arrivals(sqlite3 *db,json_t *state){
    sqlite3_stmt *st=prepare(db,"SELECT id,stamp,tracking FROM parcel_arrivals");
    if(!st)return 500;
    json_t *arrivals=json_object();
    json_object_set_new(state,"arrivals",arrivals);
    int rc;
    while((rc=sqlite3_step(st))==SQLITE_ROW)
        json_object_set_new(arrivals,text(st,2),receipt(st));
    sqlite3_finalize(st);
    if(rc!=SQLITE_DONE)return 500;
    st=prepare(db,"SELECT tracking,status FROM parcel_statuses");
    if(!st)return 500;
    json_t *statuses=json_object();
    json_object_set_new(state,"parcelStatuses",statuses);
    while((rc=sqlite3_step(st))==SQLITE_ROW)
        json_object_set_new(statuses,text(st,0),json_string(text(st,1)));
    sqlite3_finalize(st);
    return rc==SQLITE_DONE?200:500;
}

// The caller holds a read transaction or an IMMEDIATE transaction.
static int snapshot(sqlite3 *db,json_t **out,bool full){
    sqlite3_stmt *st=prepare(db,"SELECT version,sample FROM shipment WHERE id=1");
    if(!st||sqlite3_step(st)!=SQLITE_ROW){sqlite3_finalize(st);return 500;}
    json_t *state=json_pack("{s:I}","version",(json_int_t)sqlite3_column_int64(st,0));
    if(full)json_object_set_new(state,"sample",json_string(text(st,1)));
    sqlite3_finalize(st);
    if(!state||read_loads(db,state)!=200){json_decref(state);return 500;}
    st=prepare(db,"SELECT ordered_at,id,title,variant,original,sku,qty,cny,carrier,o.tracking,image_path,"
                  "who,grams,cost,currency,i.load_id,"
                  "CASE WHEN f.order_id IS NULL AND coalesce(s.status,'') NOT IN ('cancelled','returned','lost') THEN p.parcel END,"
                  "m.batch,m.shop,m.reference,m.product "
                  "FROM orders o LEFT JOIN manual_items m ON m.order_id=o.id "
                  "LEFT JOIN load_items i ON i.order_id=o.id "
                  "LEFT JOIN returned_orders f ON f.order_id=o.id "
                  "LEFT JOIN parcel_keys p ON p.order_id=o.id AND i.load_id IS NOT NULL AND o.grams IS NULL "
                  "LEFT JOIN parcel_statuses s ON s.tracking=p.parcel ORDER BY position");
    if(!st){json_decref(state);return 500;}
    json_t *membership=json_object(),*by_load=json_object(),*delivery=json_object();
    json_t *estimates=json_object();
    json_object_set_new(state,"estimatedGrams",estimates);
    json_object_set_new(state,"membership",membership);
    json_object_set_new(state,"delivery",delivery);
    json_t *orders=json_array(),*saved=json_object();
    json_object_set_new(state,"orders",orders);
    json_object_set_new(state,"saved",saved);
    json_t *manual=full?json_object():NULL;
    if(full)json_object_set_new(state,"manual",manual);
    int rc;
    while((rc=sqlite3_step(st))==SQLITE_ROW){
        if(full){
            json_t *order=json_array();
            for(int col=0;col<11;col++){
                int type=sqlite3_column_type(st,col);
                json_t *v=type==SQLITE_NULL?json_null():type==SQLITE_INTEGER?
                    json_integer(sqlite3_column_int64(st,col)):json_string(text(st,col));
                json_array_append_new(order,v);
            }
            json_array_append_new(orders,order);
            if(text(st,17))json_object_set_new(manual,text(st,1),json_pack("{s:s,s:s,s:s,s:s}",
                "batch",text(st,17),"shop",text(st,18),"reference",text(st,19),"product",text(st,20)));
        }
        if(sqlite3_column_type(st,7)==SQLITE_NULL&&!text(st,17))continue;
        json_t *row=json_pack("{s:s}","who",text(st,11));
        if(sqlite3_column_type(st,12)!=SQLITE_NULL)
            json_object_set_new(row,"grams",json_integer(sqlite3_column_int(st,12)));
        if(sqlite3_column_type(st,13)!=SQLITE_NULL){
            json_object_set_new(row,"cost",json_integer(sqlite3_column_int64(st,13)));
            json_object_set_new(row,"currency",json_string(text(st,14)));
        }
        json_object_set_new(saved,text(st,1),row);
        if(sqlite3_column_type(st,15)!=SQLITE_NULL){
            const char *key=text(st,15);
            json_t *members=json_object_get(by_load,key);
            if(!members){
                members=json_pack("{s:{},s:{}}","weighed","missing");
                json_object_set_new(by_load,key,members);
            }
            if(json_object_get(row,"grams")){
                json_object_set(json_object_get(members,"weighed"),text(st,1),row);
            }else if(sqlite3_column_type(st,16)!=SQLITE_NULL){
                const char *parcel=text(st,16);
                json_t *missing=json_object_get(members,"missing"),*items=json_object_get(missing,parcel);
                if(!items){
                    items=json_array();
                    json_object_set_new(missing,parcel,items);
                }
                json_array_append_new(items,json_string(text(st,1)));
            }
            json_object_set_new(membership,text(st,1),json_integer(sqlite3_column_int64(st,15)));
        }
    }
    sqlite3_finalize(st);
    int status=rc==SQLITE_DONE?200:500;
    const char *key;
    json_t *members;
    json_object_foreach(by_load,key,members){
        if(status!=200)break;
        status=allocate_delivery(json_object_get(json_object_get(state,"loads"),key),members,delivery,estimates);
    }
    json_decref(by_load);
    if(full&&status==200)status=read_arrivals(db,state);
    if(full&&status==200)status=read_people(db,state);
    if(full&&status==200)status=read_ledger(db,state);
    if(full&&status==200){
        json_t *details=NULL;
        status=read_pdd(db,&details);
        if(details)json_object_set_new(state,"pdd",details);
        if(status==200)status=market_details(db,details);
    }
    if(status!=200){json_decref(state);return status;}
    if(!full){json_object_del(state,"saved");json_object_del(state,"orders");}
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

static int apply_orders(sqlite3 *db,json_t *changes){
    if(!json_is_object(changes))return 422;
    // Allow edits to other fields on legacy orders without reinterpreting their currency.
    sqlite3_stmt *st=prepare(db,"UPDATE orders SET who=?,grams=?,cost=?,currency=? WHERE id=? AND EXISTS(SELECT 1 FROM parcel_keys WHERE order_id=?5) "
        "AND (?4 IS NULL OR ?4='BYN' OR (cost=?3 AND currency=?4)) "
        "AND ((cost IS ?3 AND currency IS ?4) OR NOT EXISTS(SELECT 1 FROM bank_links b "
        "JOIN manual_items m ON m.order_id=b.order_id WHERE b.order_id=orders.id)) "
        "AND ((who=?1 AND grams IS ?2) OR NOT EXISTS(SELECT 1 FROM load_items i JOIN loads l ON l.id=i.load_id "
        "WHERE i.order_id=orders.id AND l.status='delivered'))");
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
        if(sqlite3_step(st)!=SQLITE_DONE){status=500;break;}
        if(sqlite3_changes(db)!=1){status=422;break;}
    }
    sqlite3_finalize(st);
    return status;
}

static int finish(sqlite3 *db,int status,json_t **out){
    if(status==200&&sqlite3_exec(db,"COMMIT",NULL,NULL,NULL)==SQLITE_OK)return 200;
    sqlite3_exec(db,"ROLLBACK",NULL,NULL,NULL);
    json_decref(*out);*out=NULL;
    return status==200?500:status;
}
int read_state(sqlite3 *db,json_t **out){
    *out=NULL;
    if(sqlite3_exec(db,"BEGIN",NULL,NULL,NULL)!=SQLITE_OK)return 503;
    int status=snapshot(db,out,true);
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
    if(sqlite3_exec(db,"BEGIN IMMEDIATE",NULL,NULL,NULL)!=SQLITE_OK)return 503;
    int status=claim_revision(db,input);
    if(status==200&&json_object_get(input,"shipment"))status=apply_settings(db,json_object_get(input,"shipment"));
    if(status==200&&json_object_get(input,"payment"))status=link_payment(db,input);
    if(status==200)status=apply_orders(db,json_object_get(input,"changes"));
    if(status==200)status=snapshot(db,out,false);
    return finish(db,status,out);
}

// A partial parse must never create apparently unique matches. Re-uploading
// the same statement does not consume any payment a second time.
int import_statement(sqlite3 *db,json_t *preview,const char *revision,json_t **out){
    *out=NULL;
    json_t *rows=json_object_get(preview,"rows");
    if(!revision||!*revision||strspn(revision,"0123456789")!=strlen(revision))return 400;
    if(!json_array_size(rows)||number(preview,"skipped")!=0)return 422;
    if(sqlite3_exec(db,"BEGIN IMMEDIATE",NULL,NULL,NULL)!=SQLITE_OK)return 503;
    int status=500;
    sqlite3_stmt *st=prepare(db,"SELECT version,(SELECT coalesce(max(id),0) FROM bank_operations) FROM shipment WHERE id=1");
    if(!st||sqlite3_step(st)!=SQLITE_ROW)goto done;
    if(strcmp(text(st,0),revision)){status=409;goto done;}
    int64_t last=sqlite3_column_int64(st,1);
    sqlite3_finalize(st);
    st=prepare(db,bank_import);
    if(!st)goto done;
    char *payload=json_dumps(rows,JSON_COMPACT);
    if(!payload)goto done;
    int rc=sqlite3_bind_text(st,1,payload,-1,SQLITE_TRANSIENT);
    free(payload);
    if(rc!=SQLITE_OK)goto done;
    int added=0;
    while((rc=sqlite3_step(st))==SQLITE_ROW)if(sqlite3_column_int64(st,0)>last)++added;
    if(rc!=SQLITE_DONE)goto done;
    int changed=sqlite3_changes(db);
    // Replaying a statement may resolve previously unmatched payments after
    // an upgrade. The final DML in bank_match updates only newly priced rows.
    if(sqlite3_exec(db,bank_match,NULL,NULL,NULL)!=SQLITE_OK)goto done;
    if((changed||sqlite3_changes(db))&&
       sqlite3_exec(db,"UPDATE shipment SET version=version+1 WHERE id=1",NULL,NULL,NULL)!=SQLITE_OK)goto done;
    *out=json_pack("{s:i}","added",added);
    status=*out?200:500;
done:
    sqlite3_finalize(st);
    return finish(db,status,out);
}

// Default to insert-only for older clients. Updates never fall back to inserts.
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
    if(status==200)status=write_manual(db,input,batch);
    // Check delivery allocation before committing any position.
    if(status==200)status=snapshot(db,out,false);
    if(status==200)json_object_set_new(*out,"batch",json_string(batch));
    return finish(db,status,out);
}
bool valid_order_source(const char *id,const char *original,const char *sku){
    const char *digits="0123456789";
    return (market_id(id)||(field(id,17,31)&&strspn(id,digits)==6&&id[6]=='-'&&strspn(id+7,digits)==strlen(id)-7))&&
        field(original,1,512)&&field(sku,0,512);
}
static bool valid_import(json_t *row,const char **v){
    static const char *keys[]={"date","id","title","original","sku","carrier","tracking","path","who"};
    for(int i=0;i<9;++i)v[i]=json_string_value(json_object_get(row,keys[i]));
    const char *alnum="0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
    int64_t qty=number(row,"qty"),price=number(row,"cny");
    return order_time(v[0])&&valid_order_source(v[1],v[3],v[4])&&field(v[2],1,512)&&
        field(v[5],0,96)&&field(v[6],0,48)&&(!*v[6]||strlen(v[6])>=6)&&strspn(v[6],alnum)==strlen(v[6])&&
        (market_id(v[1])?market_photo(json_string_value(json_object_get(row,"market")),v[7]):field(v[7],3,512)&&*v[7]!='/'&&!strstr(v[7],"..")&&!strstr(v[7],"//")&&
        strspn(v[7],"0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_./-")==strlen(v[7]))&&
        valid_name(v[8])&&qty>0&&qty<=9999&&price>0&&bounded(price)&&
        json_is_true(json_object_get(row,"paid"));
}
int read_pdd(sqlite3 *db,json_t **out){
    sqlite3_stmt *s=prepare(db,"SELECT id,day,CASE WHEN f.order_id IS NULL THEN stage ELSE 'refunded' END,"
        "goods_id,sku_id,refresh AND f.order_id IS NULL,title_ru,variant_ru "
        "FROM pdd_sync JOIN order_localization t ON t.order_id=id LEFT JOIN pdd_refunds f ON f.order_id=id "
        "WHERE id NOT IN (SELECT order_id FROM manual_items)");
    if(!s)return 500;
    int rc;json_t *data=json_object();
    while((rc=sqlite3_step(s))==SQLITE_ROW)
        json_object_set_new(data,text(s,0),json_pack("{s:s,s:s,s:s,s:s,s:b,s:b,s:b}","day",text(s,1),"stage",text(s,2),
            "goodsId",text(s,3),"skuId",text(s,4),"refresh",sqlite3_column_int(s,5),
            "titleRu",sqlite3_column_int(s,6),"variantRu",sqlite3_column_int(s,7)));
    sqlite3_finalize(s);
    if(rc!=SQLITE_DONE){json_decref(data);return 500;}
    *out=data;return 200;
}
static int save_pdd(sqlite3 *db,json_t *row,const char *id,bool *changed){
    const char *fields[]={"stage","goodsId","skuId"},*val[3];
    for(int i=0;i<3;i++){
        json_t *v=json_object_get(row,fields[i]);
        val[i]=v?json_string_value(v):"";
        if(!val[i]||strlen(val[i])>32||(i&&strspn(val[i],"0123456789")!=strlen(val[i])))return 422;
    }
    if(!strcmp(val[0],"refunded")){
        sqlite3_stmt *refund=prepare(db,"INSERT INTO pdd_refunds(order_id) SELECT id FROM orders "
            "WHERE id=? AND cny IS NOT NULL ON CONFLICT(order_id) DO NOTHING");
        if(!refund)return 500;
        sqlite3_bind_text(refund,1,id,-1,SQLITE_STATIC);
        int rc=sqlite3_step(refund);sqlite3_finalize(refund);
        if(rc!=SQLITE_DONE)return 500;
        if(sqlite3_changes(db))*changed=true;
        val[0]="";
    }
    if(!*val[0]&&!*val[1]&&!*val[2])return 200;
    sqlite3_stmt *s=prepare(db,"INSERT INTO pdd_details(order_id,stage,goods_id,sku_id) "
       "SELECT id,?2,?3,?4 FROM orders WHERE id=?1 AND cny IS NOT NULL "
       "ON CONFLICT(order_id) DO UPDATE SET stage=coalesce(nullif(?2,''),stage),goods_id=coalesce(nullif(?3,''),goods_id),"
       "sku_id=coalesce(nullif(?4,''),sku_id) WHERE (?2<>'' AND ?2<>stage) OR (?3<>'' AND ?3<>goods_id) OR (?4<>'' AND ?4<>sku_id)");
    if(!s)return 500;
    sqlite3_bind_text(s,1,id,-1,SQLITE_STATIC);
    for(int i=0;i<3;i++)sqlite3_bind_text(s,i+2,val[i],-1,SQLITE_STATIC);
    int rc=sqlite3_step(s);sqlite3_finalize(s);
    if(rc!=SQLITE_DONE)return rc==SQLITE_CONSTRAINT?422:500;
    if(sqlite3_changes(db))*changed=true;
    return 200;
}

// Called inside the order transaction. Neither the translation nor its flags
// can be committed separately from a new purchase.
static int apply_translation(sqlite3 *db,const char *id,const char *title,json_t *fields,bool replace,bool manual){
    const char *variant=json_string_value(json_object_get(fields,"variant"));
    if(!field(id,1,64)||!field(title,1,512)||!field(variant,0,512))return 422;
    if(manual){
        // Compare with the last displayed values before writing. A cleared variant
        // is intentional, while an untouched source field can still be imported.
        sqlite3_stmt *flags=prepare(db,"UPDATE order_localization AS l SET "
            "title_ru=l.title_ru OR o.title<>?1,variant_ru=l.variant_ru OR o.variant<>?2 "
            "FROM orders AS o WHERE l.order_id=o.id AND o.id=?3 AND o.cny IS NOT NULL");
        if(!flags)return 500;
        sqlite3_bind_text(flags,1,title,-1,SQLITE_STATIC);
        sqlite3_bind_text(flags,2,variant,-1,SQLITE_STATIC);
        sqlite3_bind_text(flags,3,id,-1,SQLITE_STATIC);
        int rc=sqlite3_step(flags);sqlite3_finalize(flags);
        if(rc!=SQLITE_DONE)return 500;
    }
    sqlite3_stmt *s=prepare(db,"UPDATE orders SET title=CASE WHEN l.title_ru AND NOT ?4 THEN title ELSE ?1 END,"
        "variant=CASE WHEN l.variant_ru AND NOT ?4 THEN variant ELSE ?2 END FROM order_localization l "
        "WHERE orders.id=?3 AND l.order_id=orders.id AND cny IS NOT NULL");
    if(!s)return 500;
    sqlite3_bind_text(s,1,title,-1,SQLITE_STATIC);sqlite3_bind_text(s,2,variant,-1,SQLITE_STATIC);
    sqlite3_bind_text(s,3,id,-1,SQLITE_STATIC);sqlite3_bind_int(s,4,replace||manual);
    int rc=sqlite3_step(s);sqlite3_finalize(s);
    if(rc!=SQLITE_DONE||!sqlite3_changes(db))return 422;
    if(manual)return 200;
    s=prepare(db,"UPDATE order_localization SET title_ru=1,"
        "variant_ru=variant_ru OR (SELECT variant<>'' FROM orders WHERE id=?1) WHERE order_id=?1");
    if(!s)return 500;
    sqlite3_bind_text(s,1,id,-1,SQLITE_STATIC);
    rc=sqlite3_step(s);sqlite3_finalize(s);
    return rc==SQLITE_DONE&&sqlite3_changes(db)?200:500;
}
// A batch accepts only translated fields. Manual edits and explicit replacement
// of protected text are available only in the single-purchase editor.
static int apply_translation_batch(sqlite3 *db,json_t *items){
    json_t *ids=json_object(),*row;
    if(!ids)return 500;
    int status=200;
    size_t i;
    json_array_foreach(items,i,row){
        const char *id=json_string_value(json_object_get(row,"id"));
        const char *title=json_string_value(json_object_get(row,"title"));
        if(json_object_size(row)!=3||!id||json_object_get(ids,id)){status=422;break;}
        if(json_object_set_new(ids,id,json_true())){status=500;break;}
        status=apply_translation(db,id,title,row,false,false);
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
    if(status==200){
        if(items)status=apply_translation_batch(db,items);
        else status=apply_translation(db,json_string_value(json_object_get(in,"id")),
            json_string_value(json_object_get(in,"title")),in,json_is_true(json_object_get(in,"replaceLocalized")),
            json_is_true(json_object_get(in,"manual")));
    }
    if(status==200)*out=json_pack("{s:I}","version",(json_int_t)(number(in,"version")+1));
    return finish(db,status,out);
}

int import_orders(sqlite3 *db,json_t *input,json_t **out){
    *out=NULL;
    json_t *rows=json_object_get(input,"rows");
    int64_t version=number(input,"version");
    if(version<1||!json_array_size(rows))return 422;
    if(sqlite3_exec(db,"BEGIN IMMEDIATE",NULL,NULL,NULL)!=SQLITE_OK)return 503;
    int status=500,added=0,updated=0,skipped=0;
    json_t *ids=json_object(),*batch=json_array();
    sqlite3_stmt *check=prepare(db,"SELECT version FROM shipment WHERE id=1"),
       *insert=prepare(db,"INSERT INTO orders(ordered_at,id,title,original,sku,carrier,tracking,image_path,who,variant,qty,cny)"
                          " VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?5,?10,?11) ON CONFLICT(id) DO NOTHING"),
       *update=prepare(db,update_order);
    if(!ids||!check||!insert||!update||sqlite3_step(check)!=SQLITE_ROW)goto done;
    if(sqlite3_column_int64(check,0)!=version){status=409;goto done;}
    sqlite3_reset(check);
    if(!batch)goto done;
    int expanded=market_batch(db,rows,batch);
    if(expanded!=200){status=expanded;goto done;}
    size_t i;
    json_t *row;
    json_array_foreach(batch,i,row){
        const char *v[9];
        if(!valid_import(row,v)){status=422;goto done;}
        json_t *field_action=json_object_get(row,"action");
        const char *action=field_action?json_string_value(field_action):"add";
        if(!action || (strcmp(action,"add") && strcmp(action,"update") && strcmp(action,"force"))){
            status=422;goto done;
        }
        // Never apply two instructions to a single order within one batch.
        if(json_object_get(ids,v[1])){
            if(market_id(v[1])){status=422;goto done;}
            ++skipped;continue;
        }
        if(json_object_set_new(ids,v[1],json_true())!=0)goto done;
        bool adding=!strcmp(action,"add");
        json_t *translation=json_object_get(row,"translation");
        if(translation&&(!adding||!json_is_object(translation))){status=422;goto done;}
        sqlite3_stmt *st=adding?insert:update;
        sqlite3_reset(st);
        for(int j=0;j<9;++j)
            if(sqlite3_bind_text(st,j+1,v[j],-1,SQLITE_TRANSIENT)!=SQLITE_OK)goto done;
        if(sqlite3_bind_int64(st,10,number(row,"qty"))!=SQLITE_OK||
           sqlite3_bind_int64(st,11,number(row,"cny"))!=SQLITE_OK||
           (!adding && sqlite3_bind_int(st,12,!strcmp(action,"force"))!=SQLITE_OK))goto done;
        int rc=sqlite3_step(st);
        if(rc==SQLITE_CONSTRAINT){status=422;goto done;}
        if(rc!=SQLITE_DONE)goto done;
        bool changed=sqlite3_changes(db)!=0;
        if(adding&&changed&&market_id(v[1])){
            int link_status=market_link(db,row);
            if(link_status!=200){status=link_status;goto done;}
        }
        if(!adding||changed){
            int detail_status=save_pdd(db,row,v[1],&changed);
            if(detail_status!=200){status=detail_status;goto done;}
            if(adding&&translation){
                int translated=apply_translation(db,v[1],v[2],translation,true,false);
                if(translated!=200){status=translated;goto done;}
            }
        }
        if(!changed)++skipped;
        else if(adding)++added;
        else ++updated;
    }
    // A carrier barcode can be shared by several items. A conflicting
    // account or carrier cannot silently take ownership of an existing scan.
    if(added||updated){
        sqlite3_stmt *clash=prepare(db,
            "SELECT 1 FROM parcel_keys p JOIN orders o ON o.id=p.order_id "
            "LEFT JOIN market_parcels m ON m.order_id=o.id WHERE o.tracking<>'' AND o.id NOT IN (SELECT order_id FROM manual_items) GROUP BY p.parcel "
            "HAVING count(m.line)>0 AND (count(DISTINCT coalesce(m.market||'/'||m.account,'pdd'))>1 "
            "OR count(DISTINCT nullif(upper(trim(o.carrier)),''))>1 OR count(DISTINCT m.line)<count(m.line)) LIMIT 1");
        if(!clash)goto done;
        int rc=sqlite3_step(clash);sqlite3_finalize(clash);
        if(rc==SQLITE_ROW){status=422;goto done;}
        if(rc!=SQLITE_DONE)goto done;
    }
    // A tracking correction must not split one physical parcel across loads.
    if(updated){
        sqlite3_stmt *collision=prepare(db,
            "SELECT 1 FROM load_items i JOIN parcel_keys p ON p.order_id=i.order_id "
            "GROUP BY p.parcel HAVING min(i.load_id)<>max(i.load_id) LIMIT 1");
        if(!collision)goto done;
        int rc=sqlite3_step(collision);
        sqlite3_finalize(collision);
        if(rc==SQLITE_ROW){status=422;goto done;}
        if(rc!=SQLITE_DONE)goto done;
    }
    if((added||updated)&&sqlite3_exec(db,bank_match,NULL,NULL,NULL)!=SQLITE_OK)goto done;
    if((added||updated)&&sqlite3_exec(db,"UPDATE shipment SET version=version+1 WHERE id=1",NULL,NULL,NULL)!=SQLITE_OK)goto done;
    *out=json_pack("{s:i,s:i,s:i}","added",added,"updated",updated,"skipped",skipped);
    if(*out)status=200;
done:
    json_decref(batch);json_decref(ids);
    sqlite3_finalize(check);sqlite3_finalize(insert);sqlite3_finalize(update);
    return finish(db,status,out);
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
        sql="DELETE FROM recipients WHERE name=?1 AND NOT EXISTS(SELECT 1 FROM orders WHERE trim(who)=?1)";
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
        st=prepare(db,"UPDATE orders SET who=?2 WHERE trim(who)=?1");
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
    if(status==200)status=apply_person(db,input);
    if(status==200){
        *out=json_pack("{s:I}","version",(json_int_t)(version+1));
        status=read_people(db,*out);
    }
    return finish(db,status,out);
}

// A parcel may contain several Pinduoduo orders. Select the whole track,
// but keep separate orders with no track independent of each other.
static int move_parcels(sqlite3 *db,json_t *ids,int64_t target){
    if(!json_array_size(ids)||target<0)return 422;
    sqlite3_stmt *find=prepare(db,
        "SELECT p.order_id,l.status FROM parcel_keys src JOIN parcel_keys p ON src.parcel=p.parcel "
        "LEFT JOIN load_items i ON i.order_id=p.order_id LEFT JOIN loads l ON l.id=i.load_id "
        "WHERE src.order_id=?1 AND (i.load_id IS NOT NULL OR p.order_id NOT IN (SELECT order_id FROM returned_orders))");
    sqlite3_stmt *put=prepare(db,target?
        "INSERT INTO load_items(order_id,load_id) SELECT ?1,id FROM loads WHERE id=?2 AND status='open' "
        "ON CONFLICT(order_id) DO UPDATE SET load_id=excluded.load_id":
        "DELETE FROM load_items WHERE order_id=?1");
    int status=500;
    json_t *seen=json_object(),*v;
    size_t i;
    if(!find||!put||!seen)goto done;
    json_array_foreach(ids,i,v){
        const char *id=json_string_value(v);
        if(!id||!*id){status=422;goto done;}
        if(json_object_get(seen,id))continue;
        sqlite3_reset(find);
        sqlite3_bind_text(find,1,id,-1,SQLITE_TRANSIENT);
        int rc;
        while((rc=sqlite3_step(find))==SQLITE_ROW){
            const char *stage=text(find,1);
            if(stage&&strcmp(stage,"open")){status=422;goto done;}
            if(json_object_set_new(seen,text(find,0),json_true()))goto done;
        }
        if(rc!=SQLITE_DONE)goto done;
        if(!json_object_get(seen,id)){status=422;goto done;}
    }
    const char *id;
    json_object_foreach(seen,id,v){
        sqlite3_reset(put);
        sqlite3_bind_text(put,1,id,-1,SQLITE_TRANSIENT);
        if(target)sqlite3_bind_int64(put,2,target);
        if(sqlite3_step(put)!=SQLITE_DONE)goto done;
        if(target&&!sqlite3_changes(db)){status=422;goto done;}
    }
    status=200;
done:
    sqlite3_finalize(find);sqlite3_finalize(put);json_decref(seen);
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
    if(!strcmp(action,"assign"))return move_parcels(db,ids,*id);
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
        if(json_array_size(ids))return move_parcels(db,ids,*id);
    }
    return 200;
}

int update_loads(sqlite3 *db,json_t *input,json_t **out){
    *out=NULL;
    if(sqlite3_exec(db,"BEGIN IMMEDIATE",NULL,NULL,NULL)!=SQLITE_OK)return 503;
    int64_t id=number(input,"id");
    int status=claim_revision(db,input);
    if(status==200)status=change_load(db,input,&id);
    if(status==200)status=snapshot(db,out,false);
    if(status==200)json_object_set_new(*out,"loadId",json_integer(id));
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

static int remove_orders(sqlite3 *db,json_t *input,bool whole){
    const char *id=json_string_value(json_object_get(input,"id"));
    int64_t receipt=number(input,"receiptId"),count=number(input,"count");
    if(!field(id,1,64)||receipt<0||count<1||(!whole&&count!=1))return 422;
    // Scans can change without advancing the workspace revision. Check the
    // receipt and identify the physical parcel on the server, including a
    // manual batch with no tracking number. A cancelled import has no key.
    sqlite3_stmt *st=prepare(db,"CREATE TEMP TABLE removing AS "
        "WITH target AS (SELECT o.id,p.parcel FROM orders o LEFT JOIN parcel_keys p ON p.order_id=o.id "
        "LEFT JOIN parcel_arrivals r ON r.tracking=p.parcel WHERE o.id=?1 AND coalesce(r.id,0)=?2) "
        "SELECT o.id,t.parcel,b.payment,a.line FROM target t JOIN orders o ON o.id=t.id OR "
        "(?3 AND o.id IN (SELECT order_id FROM parcel_keys WHERE parcel=t.parcel)) "
        "LEFT JOIN bank_links b ON b.order_id=o.id LEFT JOIN market_allocations a ON a.order_id=o.id");
    if(!st)return 500;
    sqlite3_bind_text(st,1,id,-1,SQLITE_TRANSIENT);
    sqlite3_bind_int64(st,2,receipt);
    sqlite3_bind_int(st,3,whole);
    int rc=sqlite3_step(st);
    sqlite3_finalize(st);
    if(rc!=SQLITE_DONE)return 500;
    st=prepare(db,"SELECT count(*) FROM removing");
    if(!st)return 500;
    int status=sqlite3_step(st)!=SQLITE_ROW?500:sqlite3_column_int64(st,0)==count?200:409;
    sqlite3_finalize(st);
    if(status!=200)return status;
    // Keep other shares, the original bank operation and other parcels intact.
    const char *sql=
        "DELETE FROM bank_links WHERE order_id IN (SELECT id FROM removing);"
        "DELETE FROM bank_markups WHERE payment IN (SELECT payment FROM removing) "
        "AND NOT EXISTS(SELECT 1 FROM bank_links WHERE payment=bank_markups.payment);"
        "INSERT INTO market_omissions(line,part,qty) "
        "SELECT a.line,a.part,o.qty FROM market_allocations a JOIN orders o ON o.id=a.order_id "
        "WHERE a.order_id IN (SELECT id FROM removing);"
        "DELETE FROM orders WHERE id IN (SELECT id FROM removing);"
        "DELETE FROM market_lines WHERE id IN (SELECT line FROM removing) "
        "AND NOT EXISTS(SELECT 1 FROM market_allocations WHERE line=market_lines.id);"
        "DELETE FROM parcel_arrivals WHERE tracking IN (SELECT parcel FROM removing EXCEPT SELECT parcel FROM parcel_keys);"
        "DELETE FROM parcel_statuses WHERE tracking IN (SELECT parcel FROM removing EXCEPT SELECT parcel FROM parcel_keys);"
        "DROP TABLE temp.removing;";
    return sqlite3_exec(db,sql,NULL,NULL,NULL)==SQLITE_OK?200:500;
}

static int apply_removal(sqlite3 *db,json_t *input){
    const char *kind=json_string_value(json_object_get(input,"kind"));
    json_t *id=json_object_get(input,"id");
    if(!kind)return 422;
    if(!strcmp(kind,"item")||!strcmp(kind,"parcel"))return remove_orders(db,input,!strcmp(kind,"parcel"));
    if(!strcmp(kind,"person")){
        if(!person_name(json_string_value(id)))return 422;
        int status=remove_step(db,"UPDATE orders SET who='' WHERE trim(who)=?1",id,false);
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
        int status=remove_step(db,"UPDATE orders SET cost=NULL,currency=NULL WHERE currency='BYN' AND "
            "EXISTS(SELECT 1 FROM bank_links b WHERE b.payment=?1 AND b.order_id=orders.id AND b.share=orders.cost)",id,false);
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
    if(status==200)status=apply_removal(db,input);
    if(status==200)*out=json_pack("{s:I}","version",(json_int_t)(number(input,"version")+1));
    return finish(db,status,out);
}

// One revision replaces all shares of this credit or none of them. Neither
// the original debit nor the recipient's payments are part of this edit.
static int replace_credit_links(sqlite3 *db,json_t *input){
    const int64_t credit=number(input,"credit");
    json_t *parts=json_object_get(input,"items");
    if(credit<1||!json_is_array(parts))return 422;
    sqlite3_stmt *st=prepare(db,"SELECT byn FROM bank_operations WHERE id=?1 AND byn>0 AND amount>0 "
        "AND NOT EXISTS(SELECT 1 FROM automatic_bank_refunds WHERE credit=?1)");
    if(!st)return 500;
    sqlite3_bind_int64(st,1,credit);
    int rc=sqlite3_step(st);
    int64_t left=rc==SQLITE_ROW?sqlite3_column_int64(st,0):0;
    sqlite3_finalize(st);
    if(rc!=SQLITE_ROW)return rc==SQLITE_DONE?422:500;
    // Keep track of earlier shares. A later final credit blocks new links
    // but must not prevent corrections to an existing partial refund.
    st=prepare(db,"DELETE FROM bank_credit_links WHERE credit=?1 RETURNING order_id");
    if(!st)return 500;
    sqlite3_bind_int64(st,1,credit);
    json_t *prior=json_object();
    while((rc=sqlite3_step(st))==SQLITE_ROW)json_object_set_new(prior,text(st,0),json_true());
    sqlite3_finalize(st);
    if(rc!=SQLITE_DONE){json_decref(prior);return 500;}
    int status=200;
    // A final refund may differ from the debit due to exchange rates.
    // A partial refund may consume at most the outstanding goods price.
    st=prepare(db,"INSERT INTO bank_credit_links(credit,order_id,share,full_refund) "
        "SELECT ?1,o.id,?3,?4 FROM orders o JOIN parcel_keys p ON p.order_id=o.id WHERE o.id=?2 "
        "AND (?5 OR (NOT EXISTS(SELECT 1 FROM bank_links b JOIN automatic_bank_refunds f ON f.payment=b.payment WHERE b.order_id=?2 AND f.credit<>?1) "
        "AND NOT EXISTS(SELECT 1 FROM bank_credit_links WHERE order_id=?2 AND full_refund=1))) "
        "AND (?4 OR o.currency IS NOT 'BYN' OR ?3<=o.cost-coalesce("
        "(SELECT sum(share) FROM bank_credit_links WHERE order_id=?2 AND full_refund=0),0))");
    if(!st){json_decref(prior);return 500;}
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
        rc=sqlite3_step(st);
        if(rc!=SQLITE_DONE){status=rc==SQLITE_CONSTRAINT?422:500;break;}
        if(sqlite3_changes(db)!=1){status=422;break;}
        left-=share;
        sqlite3_reset(st);
    }
    json_decref(prior);
    sqlite3_finalize(st);
    return status;
}

int allocate_refund(sqlite3 *db,json_t *input,json_t **out){
    *out=NULL;
    if(sqlite3_exec(db,"BEGIN IMMEDIATE",NULL,NULL,NULL)!=SQLITE_OK)return 503;
    int status=claim_revision(db,input);
    if(status==200)status=replace_credit_links(db,input);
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
                               "ON r.tracking=p.parcel WHERE p.order_id=? AND p.order_id NOT IN (SELECT order_id FROM returned_orders)");
    if(!st)goto done;
    sqlite3_bind_text(st,1,order,-1,SQLITE_TRANSIENT);
    int rc=sqlite3_step(st);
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
    sqlite3_stmt *st=prepare(db,
        "SELECT max(l.status IS NOT 'delivered'),CASE WHEN min(f.order_id IS NOT NULL) THEN 'returned' ELSE "
        "(SELECT status FROM parcel_statuses WHERE tracking=?1 AND status IN ('delivered','cancelled','returned','lost')) END "
        "FROM orders o LEFT JOIN returned_orders f ON f.order_id=o.id "
        "LEFT JOIN load_items i ON i.order_id=o.id LEFT JOIN loads l ON l.id=i.load_id "
        "WHERE (o.cny IS NOT NULL OR o.id IN (SELECT order_id FROM manual_items)) "
        "AND upper(replace(trim(o.tracking),'-',''))=?1");
    if(!st)goto done;
    sqlite3_bind_text(st,1,track,-1,SQLITE_TRANSIENT);
    if(sqlite3_step(st)!=SQLITE_ROW)goto done;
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
