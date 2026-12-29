-- Validate the receipt and collect every dependent key before any deletion.
CREATE TEMP TABLE removing AS
-- Only deleting the last member releases the receipt and status. An
-- unavailable order can still be removed even when it has no parcel key.
WITH peers AS MATERIALIZED (SELECT order_id FROM parcel_neighbours WHERE seed=?1),
 items(id) AS (SELECT ?1 UNION SELECT order_id FROM peers WHERE ?3)
SELECT t.id,CASE WHEN ?3 OR NOT EXISTS(SELECT 1 FROM peers WHERE order_id<>?1) THEN p.parcel END AS orphan,
       b.payment,a.line
FROM orders o
LEFT JOIN parcel_keys p ON p.order_id=o.id
LEFT JOIN parcel_arrivals r ON r.tracking=p.parcel
CROSS JOIN items t
LEFT JOIN bank_links b ON b.order_id=t.id
LEFT JOIN market_allocations a ON a.order_id=t.id
WHERE o.id=?1 AND coalesce(r.id,0)=?2;
