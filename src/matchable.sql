-- Every assignment needs a free order and an unused retail debit from
-- the same shop on either the order date or its Minsk date.
WITH dates AS (
 SELECT DISTINCT substr(o.ordered_at,1,10) AS day,date(o.ordered_at,'-5 hours') AS bank_day,
        coalesce(m.market,'pdd') AS market
 FROM orders o
 LEFT JOIN market_allocations a ON a.order_id=o.id
 LEFT JOIN market_lines m ON m.id=a.line
 WHERE o.cny>0 AND o.cost IS NULL AND o.id NOT GLOB 'mp-*'
 AND o.id NOT IN (SELECT order_id FROM bank_links)
), pending AS NOT MATERIALIZED (
 SELECT cny,ordered_at FROM orders WHERE cny>0 AND cost IS NULL
)
-- Drive the bank_day_amount index once per distinct date pair and channel.
SELECT 1 FROM dates d
CROSS JOIN bank_channels c ON c.market=d.market
CROSS JOIN bank_operations b ON b.day IN (d.day,d.bank_day) AND b.source=c.source
WHERE (SELECT 1 FROM bank_operations LIMIT 1)
AND b.amount<0 AND b.byn<0 AND b.fee=0 AND b.retail=1
AND b.id NOT IN (SELECT payment FROM bank_links)
-- Check the indexed exact price first. Compute possible 3% prices and
-- shared checkout times at most once, only for unmatched CNY debits.
-- All members of a split must be unpriced and share the same timestamp.
AND (c.unit='USD' OR EXISTS(SELECT 1 FROM pending WHERE cny=-b.amount)
 OR -b.amount IN (SELECT (cny*103+50)/100 FROM pending)
 OR (SELECT 1 FROM pending GROUP BY ordered_at HAVING count(*)>1 LIMIT 1))
LIMIT 1;
