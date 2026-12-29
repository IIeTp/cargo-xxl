-- rows-v1 before the first receipt, parcel status, manual purchase,
-- load membership or bank link. Unavailable orders still hide edits.
SELECT coalesce(group_concat(purchase),''),'{}'
FROM (
 SELECT json_array(
    o.ordered_at,o.id,o.title,o.variant,o.original,o.sku,o.qty,o.cny,o.carrier,o.tracking,o.image_path,
    CASE WHEN o.cny IS NOT NULL THEN o.who END,
    CASE WHEN o.cny IS NOT NULL THEN o.grams END,
    CASE WHEN o.cny IS NOT NULL THEN o.cost END,
    CASE WHEN o.cny IS NOT NULL THEN o.currency END,
    NULL,NULL,NULL,CASE WHEN f.order_id IS NULL THEN coalesce(d.stage,'') ELSE 'refunded' END,
    coalesce(d.goods_id,''),coalesce(d.sku_id,''),
    CASE WHEN f.order_id IS NOT NULL OR o.cny IS NULL OR d.stage IN ('signed','completed') THEN 0 ELSE 1 END,
    coalesce(t.title_ru,0),coalesce(t.variant_ru,0),NULL) AS purchase
 FROM orders o
 LEFT JOIN pdd_details d ON d.order_id=o.id
 LEFT JOIN order_localization t ON t.order_id=o.id
 LEFT JOIN pdd_refunds f ON f.order_id=o.id
 ORDER BY o.position
);
