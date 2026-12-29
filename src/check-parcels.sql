-- An edit needs all neighbours of its destination labels. For a bulk
-- import, scan the normalized tracking index first. Only repeated labels
-- can put two purchases on the same parcel.
WITH candidate_labels(label) AS (
 SELECT upper(replace(trim(t.tracking),'-',''))
 FROM json_each(?1) j CROSS JOIN orders t ON t.id=j.value
 WHERE ?1 IS NOT NULL
 UNION ALL
 SELECT upper(replace(trim(tracking),'-','')) FROM orders
 WHERE ?1 IS NULL AND upper(replace(trim(tracking),'-',''))>''
 GROUP BY 1 HAVING count(*)>1
 -- A legacy label can also match the @id key of a purchase with an
 -- all-dash label. Include both sides even when each occurs just once.
 UNION ALL
 SELECT upper(replace(trim(tracking),'-','')) FROM orders
 WHERE ?1 IS NULL AND upper(replace(trim(tracking),'-','')) GLOB '@*'
 UNION ALL
 SELECT '' WHERE ?1 IS NULL AND EXISTS (
   SELECT 1 FROM orders WHERE upper(replace(trim(tracking),'-','')) GLOB '@*'
 )
)
SELECT 1 WHERE EXISTS (SELECT 1 FROM market_allocations) AND EXISTS (
 SELECT 1 FROM order_parcels o
 LEFT JOIN market_allocations a ON a.order_id=o.id
 LEFT JOIN market_lines m ON m.id=a.line
 WHERE o.tracking<>'' AND o.cny IS NOT NULL AND o.id NOT IN (SELECT order_id FROM manual_items)
   AND upper(replace(trim(o.tracking),'-','')) IN (SELECT label FROM candidate_labels)
 GROUP BY o.parcel
 HAVING count(a.line)>0 AND (
   min(coalesce(m.market||'/'||m.account,'pdd'))<>max(coalesce(m.market||'/'||m.account,'pdd'))
   OR min(nullif(upper(trim(o.carrier)),''))<>max(nullif(upper(trim(o.carrier)),''))
   OR count(DISTINCT a.line)<count(a.line)
 )
);
