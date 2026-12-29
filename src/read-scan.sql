-- One physical label can cover several purchased items. Only a group
-- where every item was refunded is closed by financial evidence.
SELECT max(l.status IS NOT 'delivered'),
       CASE WHEN min(f.order_id IS NOT NULL OR c.order_id IS NOT NULL) THEN 'returned'
            ELSE (SELECT status FROM parcel_statuses WHERE tracking=?1
                  AND status IN ('delivered','cancelled','returned','lost')) END
FROM orders o
-- Probe the two unique refund keys just for the matching purchases.
LEFT JOIN pdd_refunds f ON f.order_id=o.id
LEFT JOIN bank_credit_links c ON c.order_id=o.id AND c.full_refund=1
LEFT JOIN load_items i ON i.order_id=o.id LEFT JOIN loads l ON l.id=i.load_id
WHERE (o.cny IS NOT NULL OR o.id IN (SELECT order_id FROM manual_items))
  AND upper(replace(trim(o.tracking),'-',''))=?1;
