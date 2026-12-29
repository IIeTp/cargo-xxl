-- Probe the ID index before aggregating. Split marketplace lines need
-- the individual boxes to restore aliases, even after deleting box one.
-- Keep this decision and the aggregate on the same SQLite snapshot.
SELECT CASE WHEN EXISTS (
 SELECT 1 FROM orders WHERE id GLOB 'tb-*-*' OR id GLOB 'a8-*-*' OR id GLOB 'dw-*-*'
) THEN NULL
-- Before any of these events, only the price and the marketplace
-- stage can stop a refresh. Check once for the whole snapshot.
WHEN NOT EXISTS(SELECT 1 FROM pdd_refunds)
 AND NOT EXISTS(SELECT 1 FROM manual_items)
 AND NOT EXISTS(SELECT 1 FROM parcel_statuses)
 AND NOT EXISTS(SELECT 1 FROM parcel_arrivals)
 AND NOT EXISTS(SELECT 1 FROM loads WHERE status='delivered') THEN (
 SELECT json_group_object(id,json_object('day',day,'refresh',iif(refresh,json('true'),json('false'))))
 FROM (SELECT id,substr(ordered_at,1,10) AS day,
              CASE WHEN cny IS NULL OR id IN (SELECT order_id FROM pdd_details WHERE stage IN ('signed','completed'))
                   THEN 0 ELSE 1 END AS refresh
       FROM orders ORDER BY position)
) ELSE (
 SELECT json_group_object(id,CASE WHEN refunded
        THEN json_object('day',day,'refresh',json('false'),'refunded',json('true'))
        -- Let SQLite parse the two JSON constants once per statement.
        ELSE json_object('day',day,'refresh',iif(refresh,json('true'),json('false'))) END)
 FROM (SELECT id,day,refresh,refunded FROM extension_sync ORDER BY position)
) END;
