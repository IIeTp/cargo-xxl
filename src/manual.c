// The caller owns an IMMEDIATE transaction, the workspace and its revision.
// An entry is one shop order. Multiple entries may share one physical parcel.
#include "accounts.h"
#include "cargo.h"
#include "timing.h"
#include <curl/curl.h>
#include <stdio.h>
#include <string.h>

static sqlite3_stmt *query(sqlite3 *db,const char *sql){
    sqlite3_stmt *st=NULL;
    return sqlite3_prepare_v2(db,sql,-1,&st,NULL)==SQLITE_OK?st:NULL;
}
static const char *col(sqlite3_stmt *st,int n){return (const char *)sqlite3_column_text(st,n);}
static void bind_text(sqlite3_stmt *st,int n,const char *s){sqlite3_bind_text(st,n,s,-1,SQLITE_TRANSIENT);}
static int execute(sqlite3_stmt *st){
    int rc=sqlite3_step(st);
    sqlite3_reset(st);
    sqlite3_clear_bindings(st);
    return rc==SQLITE_DONE?200:rc==SQLITE_CONSTRAINT?422:500;
}
static int run(sqlite3 *db,const char *sql,const char *first,const char *second){
    sqlite3_stmt *st=query(db,sql);
    if(!st)return 500;
    bind_text(st,1,first);
    if(second)bind_text(st,2,second);
    int status=execute(st);
    sqlite3_finalize(st);
    return status;
}
static const char *string(json_t *item,const char *key,size_t max){
    const char *s=json_string_value(json_object_get(item,key));
    if(!s||*s==' ')return NULL;
    size_t n=0;
    for(const unsigned char *p=(const unsigned char *)s;*p;p++){
        if(*p<32||*p==127)return NULL;
        if((*p&0xc0)!=0x80&&++n>max)return NULL;
    }
    return s;
}
static json_int_t integer(json_t *obj,const char *key){
    json_t *n=json_object_get(obj,key);
    return json_is_integer(n)?json_integer_value(n):-1;
}
static bool optional(json_t *row,const char *key,json_int_t min,json_int_t max){
    json_t *n=json_object_get(row,key);
    return json_is_null(n)||(json_is_integer(n)&&json_integer_value(n)>=min&&json_integer_value(n)<=max);
}
// Parse only. The server never downloads the URL or stores an image.
static bool link_ok(const char *url){
    if(!url)return false;
    if(!*url)return true;
    if(strncmp(url,"https://",8)||strpbrk(url," \\"))return false;
    CURLU *u=curl_url();
    if(!u)return false;
    bool ok=curl_url_set(u,CURLUPART_URL,url,CURLU_DISALLOW_USER)==CURLUE_OK;
    curl_url_cleanup(u);
    return ok;
}
static void new_id(char id[36]){
    unsigned char bytes[16];
    randombytes_buf(bytes,sizeof bytes);
    memcpy(id,"mp-",3);
    sodium_bin2hex(id+3,33,bytes,sizeof bytes);
}
enum { MAX_ITEMS=500 };
typedef struct {
    const char *batch,*tracking,*carrier,*shop,*ref,*date,*stage,*attach;
    json_int_t load,receipt,payment;
    bool split;
    char key[65],old[65];
    bool shared;
} Parcel;

// A client can extend a saved entry, but cannot omit, duplicate, or replace its
// positions with rows from a different entry, including imported purchases.
static int previous(sqlite3 *db,Parcel *p,json_t *ids){
    sqlite3_stmt *st=query(db,
        "SELECT m.order_id,k.parcel,coalesce(a.id,0),l.status,s.status "
        "FROM manual_items m JOIN parcel_keys k ON k.order_id=m.order_id "
        "LEFT JOIN parcel_arrivals a ON a.tracking=k.parcel LEFT JOIN parcel_statuses s ON s.tracking=k.parcel "
        "LEFT JOIN load_items i ON i.order_id=m.order_id LEFT JOIN loads l ON l.id=i.load_id WHERE m.batch=?");
    if(!st)return 500;
    bind_text(st,1,p->batch);
    int rc,status=200;
    while((rc=sqlite3_step(st))==SQLITE_ROW){
        const char *state=col(st,4);
        if(sqlite3_column_int64(st,2)!=p->receipt){status=409;break;}
        if((col(st,3)&&strcmp(col(st,3),"open"))||
           (state&&strcmp(state,"waiting")&&strcmp(state,"transit")&&strcmp(state,"arrived"))){
            status=422;break;
        }
        snprintf(p->old,sizeof p->old,"%s",col(st,1));
        if(json_object_set(ids,col(st,0),json_true())){status=500;break;}
    }
    sqlite3_finalize(st);
    if(status!=200)return status;
    if(rc!=SQLITE_DONE)return 500;
    return *p->old?200:422;
}

// Only an explicit choice of an existing row may extend its parcel. Never
// change that parcel's receipt, status, carrier or load from this form.
static int check_parcel(sqlite3 *db,Parcel *p){
    static const char sql[]={
#embed "manual-parcel.sql" suffix(,)
    0};
    sqlite3_stmt *st=query(db,sql);
    if(!st)return 500;
    bind_text(st,1,p->key);bind_text(st,2,p->old);bind_text(st,3,p->batch);
    int rc,status=200;
    bool confirmed=false;
    while((rc=sqlite3_step(st))==SQLITE_ROW){
        const char *state=col(st,6);
        if(strcmp(col(st,0),p->key)||(*p->old&&strcmp(p->old,p->key))||
           (col(st,4)&&strcmp(col(st,4),"open"))||col(st,5)||
           (state&&strcmp(state,"waiting")&&strcmp(state,"transit")&&strcmp(state,"arrived"))){
            status=422;break;
        }
        p->shared=true;
        if(sqlite3_column_int64(st,3)!=p->load||strcmp(col(st,2),p->carrier)){status=422;break;}
        if(!strcmp(col(st,1),p->attach))confirmed=true;
    }
    sqlite3_finalize(st);
    if(status!=200)return status;
    if(rc!=SQLITE_DONE)return 500;
    if(*p->old)return *p->attach?422:200;
    return p->shared==confirmed&&confirmed==(*p->attach!=0)?200:422;
}

// A debit can pay for many independently edited parcels. Release only this
// entry's shares inside the transaction, then reserve at most the free BYN.
static int plan_payment(sqlite3 *db,Parcel *p,json_t *input,json_t *items,int32_t *parts){
    p->payment=json_object_get(input,"payment")?integer(input,"payment"):0;
    if(p->payment<0)return 422;
    if(*p->old){
        int status=run(db,"DELETE FROM bank_links WHERE order_id IN "
            "(SELECT order_id FROM manual_items WHERE batch=?)",p->batch,NULL);
        if(status!=200)return status;
        // An older open form must not silently unlink an existing payment.
        if(sqlite3_changes(db)&&!json_object_get(input,"payment"))return 422;
    }
    if(!p->payment)return json_object_get(input,"portion")?422:200;
    json_int_t portion=integer(input,"portion");
    if(portion<1||portion>INT32_MAX)return 422;
    sqlite3_stmt *st=query(db,
        "SELECT -d.byn,coalesce(sum(b.share),0) FROM bank_operations d "
        "LEFT JOIN bank_links b ON b.payment=d.id LEFT JOIN manual_items m ON m.order_id=b.order_id "
        "WHERE d.id=? AND d.byn<0 AND d.amount<0 AND d.retail=1 "
        "GROUP BY d.id HAVING count(b.order_id)=count(m.order_id)");
    if(!st)return 500;
    sqlite3_bind_int64(st,1,p->payment);
    int rc=sqlite3_step(st);
    if(rc!=SQLITE_ROW){
        sqlite3_finalize(st);
        return rc==SQLITE_DONE?422:500;
    }
    int64_t total=sqlite3_column_int64(st,0),used=sqlite3_column_int64(st,1);
    sqlite3_finalize(st);
    if(portion>total-used)return 422;
    size_t count=json_array_size(items);
    p->split=count>1||portion<total;
    if(count==1){parts[0]=(int32_t)portion;return 200;}
    int32_t weights[MAX_ITEMS];
    for(size_t i=0;i<count;i++){
        json_t *row=json_array_get(items,i);
        json_int_t qty=integer(row,"qty"),unit=integer(row,"unit");
        if(qty<1||qty>9999||unit<1||unit>999999999/qty)return 422;
        weights[i]=(int32_t)(qty*unit);
    }
    return cargo_allocate((int32_t)portion,weights,(int32_t)count,parts)?200:422;
}

typedef struct {sqlite3_stmt *insert,*update,*manual,*link,*member;} Writes;

static int save_row(sqlite3 *db,const Parcel *p,Writes *writes,json_t *row,json_t *ids,int32_t share){
    const char *title=string(row,"title",200),*variant=string(row,"variant",160),*who=string(row,"who",64);
    const char *photo=string(row,"photo",2048),*product=string(row,"product",2048);
    const char *id=string(row,"id",35);
    json_int_t qty=integer(row,"qty");
    if(!title||!*title||!variant||!who||!id||!link_ok(photo)||!link_ok(product)||qty<1||qty>9999||
       !optional(row,"unit",0,999999999/qty)||!optional(row,"cost",1,99999999999LL)||
       !optional(row,"grams",1,999999999))return 422;
    char generated[36];
    bool editing=*id!=0;
    if(editing){
        if(json_object_del(ids,id))return 422;
    }else{
        new_id(generated);id=generated;
    }
    // An UPSERT's DO UPDATE forces ABORT inside recipient_on_change,
    // overriding INSERT OR IGNORE when the new recipient already exists.
    sqlite3_stmt **slot=editing?&writes->update:&writes->insert;
    if(!*slot)*slot=query(db,editing?
        "UPDATE orders SET ordered_at=?2,title=?3,original=?3,variant=?4,sku=?4,qty=?5,cny=?6,"
        "tracking=?7,carrier=?8,image_path=?9,who=?10,grams=?11,cost=?12,currency=CASE WHEN ?12 IS NOT NULL THEN 'BYN' END "
        "WHERE id=?1 AND EXISTS(SELECT 1 FROM manual_items WHERE order_id=?1 AND batch=?13)":
        "INSERT INTO orders(id,ordered_at,title,original,variant,sku,qty,cny,tracking,carrier,image_path,who,grams,cost,currency) "
        "VALUES(?1,?2,?3,?3,?4,?4,?5,?6,?7,?8,?9,?10,?11,?12,CASE WHEN ?12 IS NOT NULL THEN 'BYN' END) "
        "ON CONFLICT(id) DO NOTHING");
    sqlite3_stmt *st=*slot;
    if(!st)return 500;
    bind_text(st,1,id);bind_text(st,2,p->date);bind_text(st,3,title);bind_text(st,4,variant);
    sqlite3_bind_int64(st,5,qty);
    if(integer(row,"unit")>=0)sqlite3_bind_int64(st,6,integer(row,"unit")*qty);
    bind_text(st,7,p->tracking);bind_text(st,8,p->carrier);bind_text(st,9,photo);bind_text(st,10,who);
    if(integer(row,"grams")>0)sqlite3_bind_int64(st,11,integer(row,"grams"));
    json_int_t cost=p->payment?share:integer(row,"cost");
    if(cost>0)sqlite3_bind_int64(st,12,cost);
    if(editing)bind_text(st,13,p->batch);
    int status=execute(st);
    if(status!=200)return status;
    if(!sqlite3_changes(db))return 409;
    st=writes->manual;
    bind_text(st,1,id);bind_text(st,2,p->batch);bind_text(st,3,p->shop);bind_text(st,4,p->ref);bind_text(st,5,product);
    status=execute(st);
    if(status!=200)return status;
    if(p->payment){
        if(share<1)return 422;
        st=writes->link;
        bind_text(st,1,id);sqlite3_bind_int64(st,2,p->payment);
        bind_text(st,3,p->split?"split":"exact");sqlite3_bind_int(st,4,share);
        status=execute(st);
        if(status!=200)return status;
    }
    st=writes->member;
    bind_text(st,1,id);
    if(p->load)sqlite3_bind_int64(st,2,p->load);
    status=execute(st);
    return status==200&&p->load&&!sqlite3_changes(db)?422:status;
}

static int save_items(sqlite3 *db,const Parcel *p,json_t *items,json_t *ids,const int32_t *parts){
    // Keep the compiled statements for this entry only. execute clears all
    // bindings, including optional weight, currency amount and unit price.
    Writes writes={0};
    writes.manual=query(db,"INSERT INTO manual_items(order_id,batch,shop,reference,product) VALUES(?1,?2,?3,?4,?5) "
        "ON CONFLICT(order_id) DO UPDATE SET shop=?3,reference=?4,product=?5");
    if(p->payment)writes.link=query(db,"INSERT INTO bank_links(order_id,payment,kind,share) VALUES(?,?,?,?)");
    writes.member=query(db,p->load?
        "INSERT INTO load_items(order_id,load_id) SELECT ?1,id FROM loads WHERE id=?2 AND status='open' "
        "ON CONFLICT(order_id) DO UPDATE SET load_id=excluded.load_id":
        "DELETE FROM load_items WHERE order_id=?");
    int status=500;
    if(!writes.manual||(p->payment&&!writes.link)||!writes.member)goto done;
    size_t i;
    json_t *row;
    json_array_foreach(items,i,row){
        status=save_row(db,p,&writes,row,ids,parts[i]);
        if(status!=200)goto done;
    }
    if(json_object_size(ids))status=422;
done:
    sqlite3_finalize(writes.insert);sqlite3_finalize(writes.update);sqlite3_finalize(writes.manual);
    sqlite3_finalize(writes.link);sqlite3_finalize(writes.member);
    return status;
}

int write_manual(sqlite3 *db,json_t *input,char batch[36]){
    const char *prior=string(input,"batch",35);
    Parcel p={.tracking=string(input,"tracking",64),.carrier=string(input,"carrier",96),
        .shop=string(input,"shop",50),.ref=string(input,"reference",80),.stage=string(input,"status",12),
        .date=string(input,"date",19),.attach=string(input,"attach",64),
        .receipt=integer(input,"receiptId"),.load=integer(input,"load")};
    json_t *items=json_object_get(input,"items");
    if(!prior||!p.tracking||!p.carrier||!p.shop||!p.ref||!p.date||!p.stage||!p.attach||p.load<0||p.receipt<0||
       !json_array_size(items)||json_array_size(items)>MAX_ITEMS||
       (strcmp(p.stage,"waiting")&&strcmp(p.stage,"transit")&&strcmp(p.stage,"arrived"))||
       (*p.tracking&&(strlen(p.tracking)<5||strspn(p.tracking,"ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789")!=strlen(p.tracking)))||
       (!*p.tracking&&!strcmp(p.stage,"arrived")&&(!*prior||!p.receipt)))return 422;
    if(*prior){
        if(strlen(prior)!=35||strncmp(prior,"mp-",3))return 422;
        memcpy(batch,prior,36);
    }else new_id(batch);
    p.batch=batch;
    if(*p.tracking)snprintf(p.key,sizeof p.key,"%s",p.tracking);
    else snprintf(p.key,sizeof p.key,"@%s",batch);
    json_t *ids=json_object();
    if(!ids)return 500;
    int status=200;
    if(*prior)PROFILE_DB_PHASE(previous,db,status=previous(db,&p,ids));
    if(status==200)PROFILE_DB_PHASE(check_parcel,db,status=check_parcel(db,&p));
    int32_t parts[MAX_ITEMS]={0};
    if(status==200)PROFILE_DB_PHASE(plan_payment,db,status=plan_payment(db,&p,input,items,parts));
    if(status==200)PROFILE_DB_PHASE(save_items,db,status=save_items(db,&p,items,ids,parts));
    json_decref(ids);
    if(status!=200||p.shared)return status;

    // Move the existing status once, after all rows have their new tracking.
    // The standard parcel_rekey_receipt trigger moves the original receipt.
    if(*p.old&&strcmp(p.old,p.key)){
        status=run(db,"UPDATE parcel_statuses SET tracking=?1 WHERE tracking=?2",p.key,p.old);
        if(status!=200)return status;
    }
    status=run(db,"INSERT INTO parcel_statuses(tracking,status) VALUES(?1,?2) "
        "ON CONFLICT(tracking) DO UPDATE SET status=?2",p.key,p.stage);
    if(status!=200)return status;
    return run(db,!strcmp(p.stage,"arrived")?
        "INSERT INTO parcel_arrivals(tracking) VALUES(?) ON CONFLICT DO NOTHING":
        "DELETE FROM parcel_arrivals WHERE tracking=?",p.key,NULL);
}
