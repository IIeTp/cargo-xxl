-- Bound the work for a small tail of unpriced purchases. A charge may
-- be one day earlier, and a competitor for that charge can be dated on
-- either side of midnight. Its own exact payment can be one day earlier
-- still. Include two days before and one after the pending range.
-- Fall back to the full history on overflow and for 1688, where an
-- external order can have lines outside the date range of a USD debit.
-- profile match_candidates
CREATE TEMP TABLE matching_days AS
 WITH pending AS (
  SELECT o.ordered_at,m.market FROM orders o
  LEFT JOIN market_allocations a ON a.order_id=o.id LEFT JOIN market_lines m ON m.id=a.line
  WHERE o.cny>0 AND o.cost IS NULL AND o.id NOT GLOB 'mp-*' LIMIT 101
 )
 SELECT CASE WHEN count(*)<=100 AND count(*) FILTER(WHERE market='1688')=0
                  AND date(max(ordered_at),'+2 days') IS NOT NULL
             THEN date(min(ordered_at),'-2 days') END AS first_day,
        date(max(ordered_at),'+2 days') AS until_day
 FROM pending HAVING count(*)>0 AND (SELECT 1 FROM bank_operations WHERE amount<0 LIMIT 1);

-- Start with exact operation dates. Keep paid and manually edited orders in
-- candidate counts so their transactions cannot be reused for a different order.
CREATE TEMP TABLE candidates AS
 SELECT o.id AS oid,coalesce(m.market,'pdd') AS market,coalesce(m.account,'') AS account,m.external_id,
        o.ordered_at,substr(o.ordered_at,1,10) AS day,date(o.ordered_at,'-5 hours') AS bank_day,o.tracking,
        o.cny AS amount,(o.cny*103+50)/100 AS with_fee,o.cost IS NULL AND l.order_id IS NULL AS free
 FROM matching_days w CROSS JOIN orders o LEFT JOIN bank_links l ON l.order_id=o.id
 LEFT JOIN market_allocations a ON a.order_id=o.id LEFT JOIN market_lines m ON m.id=a.line
 WHERE o.cny>0 AND o.id NOT GLOB 'mp-*'
 AND (w.first_day IS NULL OR (o.ordered_at>=w.first_day AND o.ordered_at<w.until_day))
 AND (m.id IS NOT NULL OR (o.id NOT GLOB 'tb-*' AND o.id NOT GLOB 'a8-*' AND o.id NOT GLOB 'dw-*'));
CREATE INDEX candidates_key ON candidates(market,day,amount);
-- The day index already covers purchases whose calendar date is the same
-- in China and Minsk. Index just the ones crossing midnight a second time.
CREATE INDEX candidates_local ON candidates(market,bank_day,amount) WHERE bank_day<>day;
CREATE INDEX candidates_group ON candidates(market,account,ordered_at,tracking);
-- Give the computed debit and checkout totals the same integer affinity
-- as candidates.amount, so SQLite can use the amount column of each index.
-- profile match_debits
CREATE TEMP TABLE debits AS
 WITH charges AS NOT MATERIALIZED (
  SELECT id AS payment,market,day,CAST(-amount AS INTEGER) AS amount,-byn AS price,
         fee=0 AND retail=1 AND byn<0 AS eligible,
         NOT EXISTS(SELECT 1 FROM bank_links WHERE payment=bank_operations.id) AS free
  FROM bank_operations JOIN bank_channels USING(source) WHERE market<>'' AND unit='CNY' AND amount<0
  -- Probe candidates_key once per channel. A market with no pending
  -- purchases cannot use any of these CNY debits. Keep all competitors
  -- (including occupied payments) in each market that can.
  AND EXISTS(SELECT 1 FROM candidates c WHERE c.market=bank_channels.market AND c.free)
 )
 -- Separate the two plans so a bounded lookup can use the day index.
 SELECT * FROM charges WHERE (SELECT first_day IS NULL FROM matching_days)
 UNION ALL
 SELECT * FROM charges WHERE day>=(SELECT first_day FROM matching_days)
                         AND day<(SELECT until_day FROM matching_days);
CREATE INDEX debits_key ON debits(market,day,amount);
CREATE TEMP TABLE assignments(oid TEXT PRIMARY KEY,payment INTEGER,kind TEXT,share INTEGER,base_cny INTEGER) STRICT;
CREATE INDEX assignment_payment ON assignments(payment);

-- Reserve charges by amount and day once for all matching rules.
CREATE TEMP TABLE debit_groups AS
 SELECT market,day,amount,min(payment) AS payment,min(price) AS price,count(*) AS copies,
        min(eligible AND free) AS usable,min(eligible) AS eligible,max(price) AS highest,sum(free) AS remaining
 FROM debits GROUP BY market,day,amount;

-- Keep a group only if its two sides have equal total and free counts.
-- profile match_ranks
CREATE TEMP TABLE repeat_groups AS
 SELECT d.market,d.day,d.amount
 FROM debit_groups d CROSS JOIN candidates o USING(market,day,amount)
 WHERE d.copies>1 AND d.eligible AND d.price=d.highest AND d.remaining>0
 GROUP BY d.rowid
 HAVING count(*)=d.copies AND sum(o.free)=d.remaining;

-- SQLite assigns consecutive rowids in SELECT order for CREATE TABLE AS.
-- Equal free counts put each group at the same offset in both tables.
CREATE TEMP TABLE repeat_orders AS
 SELECT o.oid,m.rowid AS gid FROM repeat_groups m CROSS JOIN candidates o USING(market,day,amount)
 WHERE o.free ORDER BY m.rowid,o.ordered_at,o.oid;
CREATE TEMP TABLE repeat_charges AS
 SELECT d.payment,d.price,m.rowid AS gid FROM repeat_groups m CROSS JOIN debits d USING(market,day,amount)
 WHERE d.free ORDER BY m.rowid,d.payment;
-- profile match_exact
WITH matches AS (
 SELECT o.oid,d.payment,d.price FROM repeat_orders o JOIN repeat_charges d ON o.rowid=d.rowid AND o.gid=d.gid
)
INSERT INTO assignments(oid,payment,kind,share)
 -- A single charge must also have exactly one purchase. Check free
 -- after counting so even an occupied second purchase blocks the match.
 SELECT o.oid,d.payment,'exact',d.price
 FROM debit_groups d CROSS JOIN candidates o USING(market,day,amount)
 WHERE d.copies=1 AND d.usable
 GROUP BY d.rowid
 HAVING count(*)=1 AND o.free
 UNION ALL
 SELECT oid,payment,'repeat',price FROM matches;
DROP TABLE repeat_charges;
DROP TABLE repeat_orders;
DROP TABLE repeat_groups;

-- Exact matches scan the groups. Only the remaining rules need to
-- search by market, day and amount. Build that index only if any
-- purchases are still free, keeping all competing debits together.
-- profile match_previous
CREATE TEMP TABLE debit_lookup(
 market TEXT,day TEXT,amount INTEGER,copies,payment,price,usable,
 PRIMARY KEY(market,day,amount)
) WITHOUT ROWID;
INSERT INTO debit_lookup
 SELECT market,day,amount,copies,payment,price,usable FROM debit_groups
 LIMIT CASE WHEN (SELECT count(*) FROM assignments)<(SELECT count(*) FROM candidates WHERE free)
            THEN -1 ELSE 0 END;
DROP TABLE debit_groups;

-- Marketplace timestamps are Chinese local time. Minsk is five hours behind.
-- Only an unmatched, unique early-morning purchase can cross midnight.
WITH local_day AS (
 SELECT * FROM candidates WHERE bank_day<>day
), options AS (
 SELECT o.oid,d.payment,d.price,o.free AND d.usable AS usable,
        sum(d.copies) OVER (PARTITION BY o.market,o.bank_day,o.amount) AS n
 FROM local_day o JOIN debit_lookup d ON d.market=o.market AND d.day=o.bank_day AND d.amount=o.amount
 WHERE NOT EXISTS(SELECT 1 FROM candidates k WHERE k.market=d.market AND k.day=d.day AND k.amount=d.amount)
 AND NOT EXISTS(SELECT 1 FROM debits k WHERE k.market=o.market AND k.day=o.day AND k.amount=o.amount)
 AND NOT EXISTS(SELECT 1 FROM assignments a WHERE a.oid=o.oid)
 AND NOT EXISTS(SELECT 1 FROM assignments a WHERE a.payment=d.payment)
)
INSERT INTO assignments(oid,payment,kind,share) SELECT oid,payment,'previous',price FROM options WHERE usable AND n=1;

-- A split or a surcharge needs both a usable debit group and an order
-- left after the previous rules. Evaluate the limit again after splits.
-- Limit the outer SELECT so empty window functions never open sorters.
-- With any work left, LIMIT -1 keeps every competitor, even occupied ones.
-- profile match_batches
CREATE TEMP VIEW pending_cny(max_rows) AS
 SELECT CASE WHEN (SELECT 1 FROM debit_lookup WHERE usable LIMIT 1)
                  AND (SELECT count(*) FROM assignments)<(SELECT count(*) FROM candidates WHERE free)
             THEN -1 ELSE 0 END;

-- One checkout can be dispatched in several parcels. NULL denotes the whole
-- checkout at one exact second, never an arbitrary subset of same-day orders.
-- Retain track-specific groups for separate payments made at the same second.
CREATE TEMP TABLE batches AS
 SELECT market,account,day,bank_day,ordered_at,tracking,CAST(sum(amount) AS INTEGER) AS total,sum(with_fee) AS with_fee,count(*) AS n,min(free) AS free
 FROM candidates GROUP BY market,account,ordered_at,tracking
 HAVING tracking<>'' AND count(*) BETWEEN 2 AND 100
 UNION ALL
 SELECT market,account,day,bank_day,ordered_at,NULL,CAST(sum(amount) AS INTEGER),sum(with_fee),count(*),min(free)
 FROM candidates WHERE length(ordered_at)=19 AND time(ordered_at) IS NOT NULL
 GROUP BY market,account,ordered_at HAVING count(*) BETWEEN 2 AND 100 AND (min(tracking)<>max(tracking) OR min(tracking)='')
 LIMIT (SELECT max_rows FROM pending_cny);
CREATE INDEX batches_key ON batches(market,day,total);
CREATE INDEX batches_local ON batches(market,bank_day,total) WHERE bank_day<>day;
-- Each purchase belongs to at most one tracking group and one whole
-- checkout. Separate the lookups to use all four index columns for a
-- tracked parcel, even when many parcels share the same timestamp.
CREATE TEMP TABLE batch_items AS
 SELECT b.rowid AS batch,o.oid,o.amount,o.with_fee
 FROM batches b CROSS JOIN candidates o USING(market,account,ordered_at,tracking)
 UNION ALL
 SELECT b.rowid,o.oid,o.amount,o.with_fee
 FROM batches b CROSS JOIN candidates o USING(market,account,ordered_at) WHERE b.tracking IS NULL;
CREATE INDEX batch_members ON batch_items(batch);
-- Without a batch there is no split to price, even with other free orders.
WITH possible AS (
 SELECT b.rowid AS batch,b.market,b.day,b.bank_day,b.tracking,b.n,b.total,d.payment,d.price,d.usable,
        sum(d.copies) OVER (PARTITION BY b.rowid) AS charges,
        count(*) OVER (PARTITION BY d.payment) AS groups_per_charge
 FROM batches b CROSS JOIN debit_lookup d ON d.market=b.market AND d.amount=b.total
      AND d.day IN (b.day,b.bank_day) AND (d.day=b.day OR b.tracking IS NULL OR NOT EXISTS
        (SELECT 1 FROM debits k WHERE k.market=b.market AND k.day=b.day AND k.amount=b.total))
 WHERE b.free AND NOT EXISTS(SELECT 1 FROM candidates o WHERE o.market=b.market AND o.day IN (d.day,b.day) AND o.amount=b.total)
), fractions AS (
 SELECT o.oid,p.payment,p.price,o.amount*p.price/p.total AS base,o.amount*p.price%p.total AS rem,
        count(*) OVER (PARTITION BY o.oid) AS alternatives
 FROM possible p CROSS JOIN batch_items o USING(batch)
 WHERE p.charges=1 AND p.groups_per_charge=1 AND p.usable AND p.price BETWEEN p.n AND 9000000000
 AND NOT EXISTS(SELECT 1 FROM assignments a WHERE a.payment=p.payment)
 AND NOT EXISTS(SELECT 1 FROM batch_items k CROSS JOIN debits d ON d.market=p.market AND d.amount=k.amount
                AND d.day IN (p.day,p.bank_day) WHERE k.batch=p.batch)
 AND (p.tracking IS NOT NULL OR NOT EXISTS(
      SELECT 1 FROM batch_items k CROSS JOIN debits d ON d.market=p.market AND d.amount=k.with_fee
      AND d.day IN (p.day,p.bank_day) WHERE k.batch=p.batch))
), parts AS (
 SELECT oid,payment,base+(row_number() OVER (PARTITION BY payment ORDER BY rem DESC,oid)
       <=price-sum(base) OVER (PARTITION BY payment)) AS share FROM fractions
 WHERE payment IN (SELECT payment FROM fractions GROUP BY payment HAVING max(alternatives)=1)
)
INSERT INTO assignments(oid,payment,kind,share)
 SELECT oid,payment,'split',share FROM parts
 WHERE payment NOT IN (SELECT payment FROM parts WHERE share<=0)
 LIMIT CASE WHEN EXISTS(SELECT 1 FROM batches) THEN -1 ELSE 0 END;

-- Last resort: some payment services include exactly 3% in the CNY debit.
-- Compare integer hundredths, rounding either once or per order in a batch.
-- Reserve every possible exact match, even ambiguous or manually priced ones.
-- Probe at most two dates and two rounded amounts for each target.
-- profile match_fee
WITH targets AS (
 SELECT market,oid,NULL AS batch,day,bank_day,amount AS total,with_fee,1 AS n,free FROM candidates
 UNION ALL
 SELECT market,NULL,rowid,day,bank_day,total,with_fee,n,free FROM batches
), options AS (
 SELECT t.*,d.payment,d.price,d.day AS paid_day,d.copies,d.usable,
        count(*) OVER (PARTITION BY d.payment) AS choices
 -- CROSS JOIN keeps targets on the outside of SQLite's nested loop.
 FROM targets t CROSS JOIN debit_lookup d ON d.market=t.market AND d.day IN (t.day,t.bank_day)
   AND d.amount IN (t.with_fee,(t.total*103+50)/100) AND d.amount>t.total
 -- Keep both day lookups eligible for their full composite indexes.
 WHERE NOT EXISTS(SELECT 1 FROM candidates k WHERE k.market=d.market AND k.day=d.day AND k.amount=d.amount)
 AND NOT EXISTS(SELECT 1 FROM candidates k WHERE k.market=d.market AND k.bank_day=d.day AND k.bank_day<>k.day AND k.amount=d.amount)
 AND NOT EXISTS(SELECT 1 FROM batches b WHERE b.market=d.market AND b.day=d.day AND b.total=d.amount)
 AND NOT EXISTS(SELECT 1 FROM batches b WHERE b.market=d.market AND b.bank_day=d.day AND b.bank_day<>b.day AND b.total=d.amount)
 AND NOT EXISTS(SELECT 1 FROM debits x WHERE x.market=t.market AND x.day IN (t.day,t.bank_day) AND x.amount=t.total)
), expanded AS (
 -- A single order is already identified. Only a checkout needs to look
 -- up other purchases from the same second and reserve their exact debits.
 SELECT oid,payment,price,n,total,day,paid_day,total AS amount,
        choices=1 AND copies=1 AND usable AND free AS eligible
 FROM options WHERE oid IS NOT NULL
 UNION ALL
 SELECT o.oid,p.payment,p.price,p.n,p.total,p.day,p.paid_day,o.amount,
        p.choices=1 AND p.copies=1 AND p.usable AND p.free
        AND NOT EXISTS(SELECT 1 FROM debits x WHERE x.market=p.market AND x.day IN (p.day,p.bank_day) AND x.amount=o.amount)
 FROM options p CROSS JOIN batch_items o USING(batch)
), members AS MATERIALIZED (
 -- Count competing options across both branches before filtering.
 SELECT e.*,eligible AND NOT EXISTS(SELECT 1 FROM assignments a WHERE a.oid=e.oid OR a.payment=e.payment) AS ok,
        count(*) OVER (PARTITION BY oid) AS alternatives
 FROM expanded e
), fractions AS (
 SELECT oid,payment,price,amount,amount*price/total AS base,amount*price%total AS rem
 FROM members WHERE n>1 AND payment IN (
   SELECT payment FROM members WHERE n>1 GROUP BY payment
   HAVING min(ok AND alternatives=1) AND count(*)=max(n) AND max(price) BETWEEN max(n) AND 9000000000
 )
), parts AS (
 SELECT oid,payment,amount,
        base+(row_number() OVER (PARTITION BY payment ORDER BY rem DESC,oid)
        <=price-sum(base) OVER (PARTITION BY payment)) AS share FROM fractions
)
INSERT INTO assignments(oid,payment,kind,share,base_cny)
 SELECT oid,payment,CASE WHEN day<>paid_day THEN 'previous' ELSE 'exact' END,price,amount
 FROM members WHERE n=1 AND ok AND alternatives=1
 UNION ALL
 SELECT oid,payment,'split',share,amount FROM parts
 WHERE payment NOT IN (SELECT payment FROM parts WHERE share<=0)
 LIMIT (SELECT max_rows FROM pending_cny);

-- A 1688 USD debit has no comparable CNY price. Count BOTH directions
-- before filtering occupied rows. A second charge (even CNY), account or
-- order must never make a free row look unique. One external order may
-- have several lines and its lines may have multiple physical allocations.
-- profile match_usd
CREATE INDEX candidates_1688 ON candidates(market,account,external_id) WHERE market='1688';
WITH shop_orders AS (
 SELECT account,external_id,day,bank_day,count(*) AS n,sum(amount) AS total,min(free) AS usable
 FROM candidates WHERE market='1688' GROUP BY account,external_id,day,bank_day
), days AS (
 SELECT *,day AS paid_day FROM shop_orders
 UNION ALL
 SELECT *,bank_day FROM shop_orders WHERE bank_day<>day
), charges AS (
 -- A date with multiple debits can disqualify an order, but cannot
 -- supply a unique payment. Keep its multiplicity instead of all pairs.
 SELECT day AS paid_day,min(id) AS payment,count(*) AS copies
 FROM bank_operations WHERE source IN (3,4) AND amount<0 AND (SELECT 1 FROM shop_orders LIMIT 1) GROUP BY day
), possible AS (
 SELECT o.*,d.payment,
        sum(d.copies) OVER (PARTITION BY o.account,o.external_id) AS payments,
        count(*) OVER (PARTITION BY o.paid_day) AS orders
 FROM days o JOIN charges d USING(paid_day)
), unique_pairs AS (
 SELECT p.*,-d.byn AS price FROM possible p JOIN bank_operations d ON d.id=p.payment
 WHERE p.orders=1 AND p.payments=1 AND p.usable
 AND d.source=4 AND d.retail=1 AND d.fee=0 AND d.byn<0
 AND (p.n=1 OR -d.byn BETWEEN p.n AND 9000000000)
 AND NOT EXISTS(SELECT 1 FROM bank_links WHERE payment=p.payment)
 AND NOT EXISTS(SELECT 1 FROM candidates o LEFT JOIN assignments a ON a.oid=o.oid
   WHERE o.market='1688' AND o.account=p.account AND o.external_id=p.external_id
   AND (o.day<>p.day OR o.bank_day<>p.bank_day OR a.oid IS NOT NULL))
), fractions AS (
 SELECT o.oid,p.payment,p.n,p.price,p.day,p.paid_day,
        CASE WHEN p.n=1 THEN p.price ELSE o.amount*p.price/p.total END AS base,
        CASE WHEN p.n=1 THEN 0 ELSE o.amount*p.price%p.total END AS rem
 FROM unique_pairs p JOIN candidates o USING(account,external_id) WHERE o.market='1688'
), parts AS (
 SELECT oid,payment,CASE WHEN n>1 THEN 'split' WHEN day<>paid_day THEN 'previous' ELSE 'exact' END AS kind,
        base+(row_number() OVER (PARTITION BY payment ORDER BY rem DESC,oid)
        <=price-sum(base) OVER (PARTITION BY payment)) AS share FROM fractions
)
INSERT INTO assignments(oid,payment,kind,share) SELECT oid,payment,kind,share FROM parts
 WHERE payment NOT IN (SELECT payment FROM parts WHERE share<=0)
 LIMIT CASE WHEN EXISTS(SELECT 1 FROM candidates WHERE market='1688') THEN -1 ELSE 0 END;

-- profile link_payments
INSERT INTO bank_links(order_id,payment,kind,share) SELECT oid,payment,kind,share FROM assignments;
-- Only the 3% rule can produce a debit larger than its CNY purchases.
-- It already knows each item's original amount, including split orders.
INSERT INTO bank_markups(payment,base_cny)
 SELECT payment,sum(base_cny) FROM assignments WHERE base_cny IS NOT NULL GROUP BY payment;
-- profile price_orders
UPDATE orders SET cost=a.share,currency='BYN' FROM assignments a WHERE orders.id=a.oid AND orders.cny>0 AND orders.cost IS NULL;
DROP VIEW pending_cny;
DROP TABLE matching_days;
DROP TABLE assignments;
DROP TABLE debit_lookup;
DROP TABLE candidates;
DROP TABLE debits;
DROP TABLE batch_items;
DROP TABLE batches;
