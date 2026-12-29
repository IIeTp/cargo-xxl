-- Unweighed parcels affect a report only through the choice of rounding
-- group. Check for the first eligible parcel once per billed load.
WITH billed AS MATERIALIZED (
 SELECT l.id,EXISTS(
   SELECT 1 FROM load_items i JOIN order_parcels o ON o.id=i.order_id
   LEFT JOIN parcel_statuses s ON s.tracking=o.parcel
   WHERE i.load_id=l.id AND o.grams IS NULL
     AND (o.cny IS NOT NULL OR EXISTS(SELECT 1 FROM manual_items WHERE order_id=o.id))
     -- Probe the same two indexes as read-weights.sql. Querying the
     -- UNION view here would build an index of all recipients' refunds.
     AND o.id NOT IN (SELECT order_id FROM pdd_refunds)
     AND NOT EXISTS(SELECT 1 FROM bank_credit_links WHERE order_id=o.id AND full_refund=1)
     AND coalesce(s.status,'') NOT IN ('cancelled','returned','lost')
 ) AS has_missing
 FROM loads l
 WHERE l.gross IS NOT NULL AND l.tare_pending=0 AND l.id IN (
   SELECT i.load_id FROM orders o JOIN load_items i ON i.order_id=o.id
   WHERE o.who<>'' AND o.who=?1 AND o.grams IS NOT NULL
 )
)
-- Keep the weights of every participant in purchase order for rounding ties.
SELECT o.id,o.who,o.grams,i.load_id,b.has_missing
FROM billed b CROSS JOIN load_items i ON i.load_id=b.id
CROSS JOIN orders o ON o.id=i.order_id
WHERE o.grams IS NOT NULL
  AND (o.cny IS NOT NULL OR EXISTS(SELECT 1 FROM manual_items WHERE order_id=o.id))
ORDER BY o.position;
