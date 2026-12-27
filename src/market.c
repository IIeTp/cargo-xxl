#include "store.h"
#include <sodium.h>
#include <stdio.h>
#include <string.h>

// The browser uses the same canonical identity. Keep large numeric IDs as text.
// Never derive an item's identity from the carrier, price, title or picture.
static const char *str(json_t *obj,const char *key){
    return json_string_value(json_object_get(obj,key));
}
static bool token(const char *s,size_t limit){
    const char *chars="ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";
    return s&&*s&&strlen(s)<=limit&&strspn(s,chars)==strlen(s);
}
bool market_id(const char *s){
    if(!s||(strncmp(s,"tb-",3)&&strncmp(s,"a8-",3)&&strncmp(s,"dw-",3)))return false;
    s+=3;
    if(strspn(s,"0123456789abcdef")!=32)return false;
    s+=32;
    return !*s||(*s=='-'&&s[1]&&strlen(s+1)<=3&&strspn(s+1,"0123456789")==strlen(s+1));
}
static bool identity(json_t *row){
    const char *shop=str(row,"market"),*alias=str(row,"account"),*order=str(row,"orderId"),*line=str(row,"lineId");
    const char *id=str(row,"id");
    if(!shop)return false;
    const char *prefix=!strcmp(shop,"taobao")?"tb-":!strcmp(shop,"1688")?"a8-":!strcmp(shop,"dewu")?"dw-":NULL;
    if(!prefix||!token(alias,24)||
       !token(order,36)||!token(line,36)||!market_id(id)||strlen(id)!=35)return false;
    char data[128],expected[36];
    snprintf(data,sizeof data,"%s/%s/%s/%s",shop,alias,order,line);
    unsigned char hash[crypto_hash_sha256_BYTES];
    crypto_hash_sha256(hash,(const unsigned char *)data,strlen(data));
    memcpy(expected,prefix,3);
    sodium_bin2hex(expected+3,33,hash,16);
    return !strcmp(id,expected);
}
static bool subdomain(const char *host,const char *end,const char *suffix){
    size_t n=strlen(suffix);
    return (size_t)(end-host)>n&&!memcmp(end-n,suffix,n);
}
bool market_photo(const char *market,const char *url){
    if(!url||strlen(url)>512)return false;
    if(!*url)return true;
    if(strncmp(url,"https://",8)||strstr(url,".."))return false;
    const char *host=url+8,*path=strchr(host,'/');
    if(!path||!path[1]||!market)return false;
    if(!strcmp(market,"dewu")){
        if(!subdomain(host,path,".poizon.com")&&!subdomain(host,path,".dewu.com"))return false;
    }else if(!subdomain(host,path,".alicdn.com"))return false;
    return strspn(host,"abcdefghijklmnopqrstuvwxyz0123456789.-")==(size_t)(path-host)&&
        strspn(path,"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_.~%+/@,=-")==strlen(path);
}
static int execute(sqlite3 *db,const char *sql,json_t *row,const char *line,int part){
    sqlite3_stmt *s=NULL;
    if(sqlite3_prepare_v2(db,sql,-1,&s,NULL)!=SQLITE_OK)return 500;
    sqlite3_bind_text(s,1,line,-1,SQLITE_STATIC);
    if(part){
        sqlite3_bind_text(s,2,str(row,"id"),-1,SQLITE_STATIC);
        sqlite3_bind_int(s,3,part);
    }else{
        const char *keys[]={"market","account","orderId","lineId"};
        for(int i=0;i<4;i++)sqlite3_bind_text(s,i+2,str(row,keys[i]),-1,SQLITE_STATIC);
    }
    int rc=sqlite3_step(s);
    sqlite3_finalize(s);
    return rc==SQLITE_DONE?200:rc==SQLITE_CONSTRAINT?422:500;
}
int market_link(sqlite3 *db,json_t *row){
    char line[36];
    memcpy(line,str(row,"id"),35);line[35]=0;
    int part=(int)json_integer_value(json_object_get(row,"part"));
    if(part==1){
        int rc=execute(db,"INSERT INTO market_lines VALUES(?1,?2,?3,?4,?5)",row,line,0);
        if(rc!=200)return rc;
    }
    return execute(db,"INSERT INTO market_allocations(line,order_id,part) VALUES(?1,?2,?3)",row,line,part);
}

// Split only with an explicit, complete composition. A stored split must never
// collapse to one row because a later list page omitted logistics details.
static int expand(sqlite3 *db,json_t *row,json_t *batch){
    const char *base=str(row,"id"),*action=str(row,"action");
    if(!identity(row)||!str(row,"tracking")||(json_object_get(row,"action")&&!action))return 422;
    const bool adding=!action||!strcmp(action,"add");
    json_t *parts=json_object_get(row,"parcels");
    size_t count=parts?json_array_size(parts):1;
    if(count==0||count>100||json_array_size(batch)+count>100000)return 422;
    sqlite3_stmt *st=NULL;
    if(sqlite3_prepare_v2(db,"SELECT a.part,o.tracking,o.carrier,o.qty,"
        "o.grams IS NOT NULL OR o.cost IS NOT NULL OR s.status IS NOT NULL OR i.load_id IS NOT NULL "
        "OR r.id IS NOT NULL OR f.order_id IS NOT NULL OR b.order_id IS NOT NULL "
        "OR EXISTS(SELECT 1 FROM bank_credit_links WHERE order_id=o.id) "
        "FROM market_allocations a JOIN orders o ON o.id=a.order_id JOIN parcel_keys p ON p.order_id=o.id "
        "LEFT JOIN parcel_statuses s ON s.tracking=p.parcel LEFT JOIN load_items i ON i.order_id=o.id "
        "LEFT JOIN parcel_arrivals r ON r.tracking=p.parcel LEFT JOIN pdd_refunds f ON f.order_id=o.id "
        "LEFT JOIN bank_links b ON b.order_id=o.id WHERE a.line=?1 "
        "UNION ALL SELECT part,NULL,NULL,qty,1 FROM market_omissions WHERE line=?1 ORDER BY 1",-1,&st,NULL)!=SQLITE_OK)return 500;
    sqlite3_bind_text(st,1,base,-1,SQLITE_STATIC);
    size_t old=0,first=0;int rc;
    bool locked=false;
    json_t *saved=json_array();
    while((rc=sqlite3_step(st))==SQLITE_ROW){
        old++;
        const char *tracking=(const char *)sqlite3_column_text(st,1);
        if(tracking&&!first)first=old;
        json_array_append_new(saved,json_pack("{s:s?,s:s?,s:i}","tracking",tracking,
            "carrier",sqlite3_column_text(st,2),"qty",sqlite3_column_int(st,3)));
        locked|=sqlite3_column_int(st,4)!=0;
    }
    sqlite3_finalize(st);
    int status=422;
    if(rc!=SQLITE_DONE){status=500;goto done;}
    if(adding&&old){
        // Deduplicate against a surviving part even if the base row was deleted.
        if(!first)goto done;
        json_t *copy=json_copy(row);
        if(first>1){
            char id[48];snprintf(id,sizeof id,"%s-%u",base,(unsigned)first);
            json_object_set_new(copy,"id",json_string(id));
        }
        status=json_array_append_new(batch,copy)==0?200:500;goto done;
    }
    if(!adding&&!old)goto done;
    if(old>1&&!parts){
        if(*str(row,"tracking"))goto done;
        parts=saved;count=old;
    }
    if(old&&old!=count&&(old>1||locked))goto done;
    const json_int_t total=json_integer_value(json_object_get(row,"cny"));
    const json_int_t units=json_integer_value(json_object_get(row,"qty"));
    if(units<1||units>9999||total<1||total>999999999)goto done;
    json_int_t used=0,assigned=0;
    for(size_t i=0;i<count;i++){
        json_t *piece=parts?json_array_get(parts,i):row,*prior=json_array_get(saved,i);
        const char *tracking=str(piece,"tracking"),*carrier=str(piece,"carrier");
        json_int_t qty=json_integer_value(json_object_get(piece,"qty"));
        const char *previous=str(prior,"tracking");
        if(qty<1||qty>units-used)goto done;
        if(parts!=saved&&(!tracking||!carrier))goto done;
        if(parts&&parts!=saved&&(!*tracking||(i&&strcmp(str(json_array_get(parts,i-1),"tracking"),tracking)>=0)))goto done;
        if(previous&&(locked||old>1)&&*previous&&*tracking&&strcmp(previous,tracking))goto done;
        if(prior&&locked&&qty!=json_integer_value(json_object_get(prior,"qty")))goto done;
        used+=qty;
        // Cumulative rounding preserves the price down to the last 0.01 CNY.
        json_int_t to=(total*used+units/2)/units;
        if(to<=assigned)goto done;
        if(prior&&!previous){assigned=to;continue;}
        json_t *part=json_copy(row);
        json_object_del(part,"parcels");
        json_object_set_new(part,"part",json_integer((json_int_t)i+1));
        json_object_set_new(part,"qty",json_integer(qty));
        json_object_set_new(part,"cny",json_integer(to-assigned));
        json_object_set_new(part,"tracking",json_string(tracking));
        json_object_set_new(part,"carrier",json_string(carrier));
        assigned=to;
        if(i){
            char id[48];snprintf(id,sizeof id,"%s-%u",base,(unsigned)i+1);
            json_object_set_new(part,"id",json_string(id));
            if(!adding&&i>=old)json_object_set_new(part,"action",json_string("add"));
        }
        if(json_array_append_new(batch,part)!=0){status=500;goto done;}
    }
    if(used==units)status=200;
done:
    json_decref(saved);
    return status;
}
int market_batch(sqlite3 *db,json_t *rows,json_t *batch){
    size_t i;json_t *row;
    json_array_foreach(rows,i,row){
        if(json_object_get(row,"market")){
            int rc=expand(db,row,batch);
            if(rc!=200)return rc;
        }else{
            if(market_id(str(row,"id"))||json_object_get(row,"parcels"))return 422;
            if(json_array_append(batch,row)!=0)return 500;
        }
    }
    return 200;
}

// Administrative metadata is deliberately absent from the extension sync
// plan and personal reports. Those only need the row key or marketplace.
int market_details(sqlite3 *db,json_t *items){
    sqlite3_stmt *s=NULL;
    if(sqlite3_prepare_v2(db,"SELECT order_id,market,account,external_id,line_id,line,row_number() OVER (PARTITION BY line ORDER BY part),"
        "count(*) OVER (PARTITION BY line) FROM market_parcels",-1,&s,NULL)!=SQLITE_OK)return 500;
    int rc;
    while((rc=sqlite3_step(s))==SQLITE_ROW){
        json_t *item=json_object_get(items,(const char *)sqlite3_column_text(s,0));
        const char *names[]={"market","account","orderId","lineId","line"};
        for(int i=1;i<=5;i++)json_object_set_new(item,names[i-1],json_string((const char *)sqlite3_column_text(s,i)));
        json_object_set_new(item,"part",json_integer(sqlite3_column_int(s,6)));
        json_object_set_new(item,"parts",json_integer(sqlite3_column_int(s,7)));
    }
    sqlite3_finalize(s);
    return rc==SQLITE_DONE?200:500;
}
