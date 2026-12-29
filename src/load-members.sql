-- Refunded items may move only if they already belong to a load.
SELECT p.order_id,l.status
FROM parcel_neighbours p
LEFT JOIN load_items i ON i.order_id=p.order_id
LEFT JOIN loads l ON l.id=i.load_id
WHERE p.seed=?1 AND (i.load_id IS NOT NULL OR (
 p.order_id NOT IN (SELECT order_id FROM pdd_refunds)
 AND NOT EXISTS(SELECT 1 FROM bank_credit_links WHERE order_id=p.order_id AND full_refund=1)
));
