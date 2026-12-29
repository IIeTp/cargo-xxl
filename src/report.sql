-- The name is resolved from the personal link inside the current workspace.
-- Refunds are per order. A shared credit must never expose another share.
-- SQLite escapes all text. The caller adds the delivery amount, the
-- recipient's share of a credit, the public product fields and the load ID.
SELECT o.id,json_object(
       'title',o.title,'variant',o.variant,'qty',o.qty,'cny',o.cny,'photo',o.image_path,
       'cost',CASE WHEN o.currency='BYN' THEN o.cost END,'grams',o.grams,
       'goodsId',CASE WHEN m.order_id IS NULL THEN coalesce(d.goods_id,'') END,
       'status',CASE
            WHEN final.order_id IS NOT NULL OR (m.order_id IS NULL AND o.id IN (SELECT order_id FROM pdd_refunds))
              THEN 'returned'
            WHEN NOT EXISTS(SELECT 1 FROM parcel_statuses) AND NOT EXISTS(SELECT 1 FROM parcel_arrivals)
              THEN CASE WHEN l.status='delivered' THEN 'delivered' ELSE coalesce(nullif(d.stage,''),'transit') END
            -- Normalize once. A parcel status takes precedence over a
            -- delivered load, which in turn takes precedence over a scan.
            ELSE (SELECT coalesce((SELECT s.status FROM parcel_statuses s WHERE s.tracking=parcel_key),
                     CASE WHEN l.status='delivered' THEN 'delivered'
                          WHEN parcel_key IN (SELECT tracking FROM parcel_arrivals) THEN 'arrived'
                          ELSE coalesce(nullif(d.stage,''),'transit') END)
                  FROM (SELECT replace(o.parcel,' ','') AS parcel_key)) END),
       o.grams,i.load_id,
       (SELECT sum(c.share) FROM bank_credit_links c WHERE c.order_id=o.id) AS refund,
       final.order_id IS NOT NULL,
       CASE WHEN ml.market IS NOT NULL THEN json_quote(ml.market) END,
       CASE WHEN m.product<>'' THEN json_quote(m.product) END
FROM order_parcels o
LEFT JOIN manual_items m ON m.order_id=o.id
LEFT JOIN pdd_details d ON d.order_id=o.id AND m.order_id IS NULL
LEFT JOIN bank_credit_links final ON final.order_id=o.id AND final.full_refund=1
LEFT JOIN load_items i ON i.order_id=o.id
LEFT JOIN loads l ON l.id=i.load_id
LEFT JOIN market_allocations x ON x.order_id=o.id
LEFT JOIN market_lines ml ON ml.id=x.line
WHERE o.who<>'' AND o.who=?1 AND (o.cny IS NOT NULL OR m.order_id IS NOT NULL)
ORDER BY o.position;
