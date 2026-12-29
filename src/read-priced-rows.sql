-- All purchases have CNY prices. No manual rows, delivered loads,
-- parcel events or refunds apply. A final stage alone stops a refresh.
SELECT coalesce(group_concat(purchase),''),'{}'
FROM (
 SELECT json_array(
    o.ordered_at,o.id,o.title,o.variant,o.original,o.sku,o.qty,o.cny,o.carrier,o.tracking,o.image_path,
    o.who,o.grams,o.cost,o.currency,b.payment,b.kind,b.share,
    coalesce(d.stage,''),coalesce(d.goods_id,''),coalesce(d.sku_id,''),
    CASE WHEN d.stage IN ('signed','completed') THEN 0 ELSE 1 END,
    coalesce(t.title_ru,0),coalesce(t.variant_ru,0),i.load_id) AS purchase
 FROM orders o
 LEFT JOIN pdd_details d ON d.order_id=o.id
 LEFT JOIN load_items i ON i.order_id=o.id
 LEFT JOIN order_localization t ON t.order_id=o.id
 LEFT JOIN bank_links b ON b.order_id=o.id
 ORDER BY o.position
);
