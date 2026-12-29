#ifndef CARGO_IMPORT_H
#define CARGO_IMPORT_H
#include <jansson.h>

// app/import.js sends the order fields in SQLite binding order, then
// optional metadata. market-v1 adds five fields after the pdd-v1 prefix.
enum {
    pdd_id=1,pdd_carrier=5,pdd_tracking,pdd_qty=9,pdd_cny,pdd_paid,pdd_action,
    pdd_stage,pdd_goods,pdd_sku,pdd_translation,pdd_columns,
    shop_market=pdd_columns,shop_account,shop_order,shop_line,shop_parcels,shop_columns
};
static const char *const order_keys[]={
    "date","id","title","original","sku","carrier","tracking","path","who",
    "qty","cny","paid","action","stage","goodsId","skuId","translation",
    "market","account","orderId","lineId","parcels"
};
static_assert(sizeof order_keys/sizeof *order_keys==shop_columns);

static inline json_t *order_field(json_t *row,int column){
    if(!json_is_array(row))return json_object_get(row,order_keys[column]);
    json_t *value=json_array_get(row,(size_t)column);
    // JSON.stringify writes null in place of omitted optional properties.
    return column>=pdd_action&&json_is_null(value)?NULL:value;
}
#endif
