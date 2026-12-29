-- A single recorded weight, payment or shipment locks the whole line.
-- Deleted parts are handled by expand() while reading the saved split.
SELECT 1 FROM market_allocations a JOIN order_parcels o ON o.id=a.order_id
WHERE a.line=?1 AND (o.cny IS NOT NULL OR o.id IN (SELECT order_id FROM manual_items))
  AND (o.grams IS NOT NULL OR o.cost IS NOT NULL
    OR o.id IN (SELECT order_id FROM load_items)
    OR o.id IN (SELECT order_id FROM pdd_refunds)
    OR o.id IN (SELECT order_id FROM bank_links)
    OR EXISTS(SELECT 1 FROM bank_credit_links WHERE order_id=o.id)
    OR o.parcel IN (SELECT tracking FROM parcel_statuses)
    OR o.parcel IN (SELECT tracking FROM parcel_arrivals))
LIMIT 1;
