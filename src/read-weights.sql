-- Position breaks rounding ties even if orders joined a load out of order.
SELECT o.id,who,grams,i.load_id,
 -- Only unweighed orders need an estimate. Check both sources of
 -- returned_orders by key without materializing the full refund history.
 -- Once an empty table is detected, skip its per-purchase index probe.
 CASE WHEN o.grams IS NULL
      AND o.id NOT IN (SELECT order_id FROM pdd_refunds)
      AND (NOT EXISTS(SELECT 1 FROM bank_credit_links) OR
           NOT EXISTS(SELECT 1 FROM bank_credit_links WHERE order_id=o.id AND full_refund=1))
 THEN (SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM parcel_statuses) OR
                        NOT EXISTS(SELECT 1 FROM parcel_statuses s WHERE s.tracking=parcel_key
                                   AND s.status IN ('cancelled','returned','lost'))
                   THEN parcel_key END
       FROM (SELECT o.parcel AS parcel_key)) END
FROM load_items i CROSS JOIN order_parcels o ON o.id=i.order_id
WHERE o.cny IS NOT NULL OR EXISTS(SELECT 1 FROM manual_items WHERE order_id=o.id)
ORDER BY o.position;
