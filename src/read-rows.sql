-- rows-v1 keeps the original eleven order columns, then appends the
-- editable fields, debit link, Pinduoduo metadata and load ID.
-- Encode each row before yielding it in position order. Only json_array
-- output enters group_concat. encode_state adds the outer brackets once
-- it has the final output buffer, including for an empty list.
SELECT coalesce(group_concat(purchase),''),
       (SELECT json_group_object(order_id,json_object(
          'batch',batch,'shop',shop,'reference',reference,'product',product)) FROM manual_items)
FROM (
 SELECT json_array(
    ordered_at,id,title,variant,original,sku,qty,cny,carrier,tracking,image_path,
    CASE WHEN cny IS NOT NULL OR manual THEN who END,
    CASE WHEN cny IS NOT NULL OR (grams IS NOT NULL AND manual) THEN grams END,
    CASE WHEN cny IS NOT NULL OR (cost IS NOT NULL AND manual) THEN cost END,
    CASE WHEN cny IS NOT NULL OR (currency IS NOT NULL AND manual) THEN currency END,
    payment,kind,share,status,goods_id,sku_id,active,title_ru,variant_ru,
    CASE WHEN cny IS NOT NULL OR (load_id IS NOT NULL AND manual) THEN load_id END) AS purchase
 FROM (
    -- Put the fast price test directly in CASE so SQLite can skip
    -- the manual index even when this subquery is flattened.
    SELECT o.*,o.id IN (SELECT order_id FROM manual_items) AS manual,
           b.payment,b.kind,b.share,
           CASE WHEN f.order_id IS NULL THEN o.stage ELSE 'refunded' END AS status,
           o.refresh AND f.order_id IS NULL AS active,
           coalesce(t.title_ru,0) AS title_ru,coalesce(t.variant_ru,0) AS variant_ru
    FROM order_sync o
    LEFT JOIN order_localization t ON t.order_id=o.id
    LEFT JOIN pdd_refunds f ON f.order_id=o.id
    LEFT JOIN bank_links b ON b.order_id=o.id
 )
 ORDER BY position
);
