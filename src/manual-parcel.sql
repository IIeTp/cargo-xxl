-- Validate both the previous parcel and the proposed one. A new label may
-- have no order yet. Use the same three lookups as parcel_neighbours.
WITH labels(parcel) AS (SELECT ?1 UNION SELECT ?2 WHERE ?2<>'')
SELECT src.parcel,o.id,o.carrier,coalesce(i.load_id,0),l.status,
       coalesce(f.order_id,c.order_id),s.status
FROM labels src CROSS JOIN order_parcels o ON (
   upper(replace(trim(o.tracking),'-',''))=src.parcel
   OR (substr(src.parcel,1,1)='@' AND o.id=substr(src.parcel,2))
   OR (substr(src.parcel,1,1)='@' AND o.id IN (
         SELECT order_id FROM manual_items WHERE batch=substr(src.parcel,2)))
)
LEFT JOIN manual_items m ON m.order_id=o.id
LEFT JOIN load_items i ON i.order_id=o.id
LEFT JOIN loads l ON l.id=i.load_id
LEFT JOIN pdd_refunds f ON f.order_id=o.id
LEFT JOIN bank_credit_links c ON c.order_id=o.id AND c.full_refund=1
LEFT JOIN parcel_statuses s ON s.tracking=src.parcel
WHERE o.parcel=src.parcel AND (o.cny IS NOT NULL OR m.order_id IS NOT NULL)
 AND m.batch IS NOT ?3;
