SELECT a.part,o.tracking,o.carrier,o.qty
FROM market_allocations a JOIN orders o ON o.id=a.order_id
-- Same eligibility as parcel_keys. Status changes need no parcel lookup.
WHERE a.line=?1 AND (o.cny IS NOT NULL OR o.id IN (SELECT order_id FROM manual_items))
UNION ALL
SELECT part,NULL,NULL,qty FROM market_omissions WHERE line=?1
ORDER BY 1;
