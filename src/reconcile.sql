-- Start with exact operation dates. Keep paid and manually edited orders in
-- candidate counts so their transactions cannot be reused for a different order.
CREATE TEMP TABLE candidates AS
 SELECT o.id AS oid,coalesce(m.market,'pdd') AS market,coalesce(m.account,'') AS account,m.external_id,
        o.ordered_at,substr(o.ordered_at,1,10) AS day,date(o.ordered_at,'-5 hours') AS bank_day,o.tracking,
        o.cny AS amount,(o.cny*103+50)/100 AS with_fee,o.cost IS NULL AND l.order_id IS NULL AS free
 FROM orders o LEFT JOIN bank_links l ON l.order_id=o.id
 LEFT JOIN market_allocations a ON a.order_id=o.id LEFT JOIN market_lines m ON m.id=a.line
 WHERE o.cny>0 AND o.id NOT GLOB 'mp-*'
 AND (m.id IS NOT NULL OR (o.id NOT GLOB 'tb-*' AND o.id NOT GLOB 'a8-*' AND o.id NOT GLOB 'dw-*'));
CREATE INDEX candidates_key ON candidates(market,day,amount);
CREATE INDEX candidates_local ON candidates(market,bank_day,amount);
CREATE INDEX candidates_group ON candidates(market,account,ordered_at,tracking);
CREATE TEMP TABLE debits AS
 SELECT id AS payment,market,day,-amount AS amount,-byn AS price,
        fee=0 AND retail=1 AND byn<0 AS eligible,
        NOT EXISTS(SELECT 1 FROM bank_links WHERE payment=bank_operations.id) AS free
 FROM bank_operations JOIN bank_channels USING(source) WHERE market<>'' AND unit='CNY' AND amount<0;
CREATE INDEX debits_key ON debits(market,day,amount);
CREATE TEMP TABLE assignments(oid TEXT PRIMARY KEY,payment INTEGER,kind TEXT,share INTEGER) STRICT;
CREATE INDEX assignment_payment ON assignments(payment);

-- Repeated totals can be paired only if every possible pairing has the same price.
-- Rank unassigned rows first so later imports keep existing pairs intact.
WITH purchases AS (
 SELECT *,count(*) OVER w AS n,sum(free) OVER w AS remaining,
        row_number() OVER (w ORDER BY free DESC,ordered_at,oid) AS rn
 FROM candidates WINDOW w AS (PARTITION BY market,day,amount)
), charges AS (
 SELECT *,count(*) OVER w AS n,sum(free) OVER w AS remaining,
        row_number() OVER (w ORDER BY free DESC,payment) AS rn,
        min(price) OVER w AS lo,max(price) OVER w AS hi,min(eligible) OVER w AS usable
 FROM debits WINDOW w AS (PARTITION BY market,day,amount)
)
INSERT INTO assignments
 SELECT o.oid,d.payment,CASE WHEN o.n=1 THEN 'exact' ELSE 'repeat' END,d.price
 FROM purchases o JOIN charges d USING(market,day,amount,n,remaining,rn)
 WHERE d.usable AND o.free AND d.free AND d.lo=d.hi;

-- Marketplace timestamps are Chinese local time. Minsk is five hours behind.
-- Only an unmatched, unique early-morning purchase can cross midnight.
WITH local_day AS (
 SELECT * FROM candidates WHERE bank_day<>day
), options AS (
 SELECT o.oid,d.payment,d.price,o.free AND d.free AND d.eligible AS usable,
        count(*) OVER (PARTITION BY o.market,o.bank_day,o.amount) AS n
 FROM local_day o JOIN debits d ON d.market=o.market AND d.day=o.bank_day AND d.amount=o.amount
 WHERE NOT EXISTS(SELECT 1 FROM candidates k WHERE k.market=d.market AND k.day=d.day AND k.amount=d.amount)
 AND NOT EXISTS(SELECT 1 FROM debits k WHERE k.market=o.market AND k.day=o.day AND k.amount=o.amount)
 AND NOT EXISTS(SELECT 1 FROM assignments a WHERE a.oid=o.oid)
 AND NOT EXISTS(SELECT 1 FROM assignments a WHERE a.payment=d.payment)
)
INSERT INTO assignments SELECT oid,payment,'previous',price FROM options WHERE usable AND n=1;

-- One checkout can be dispatched in several parcels. NULL denotes the whole
-- checkout at one exact second, never an arbitrary subset of same-day orders.
-- Retain track-specific groups for separate payments made at the same second.
CREATE TEMP TABLE batches AS
 SELECT market,account,day,bank_day,ordered_at,tracking,sum(amount) AS total,sum(with_fee) AS with_fee,count(*) AS n,min(free) AS free
 FROM candidates GROUP BY market,account,ordered_at,tracking
 HAVING tracking<>'' AND count(*) BETWEEN 2 AND 100
 UNION ALL
 SELECT market,account,day,bank_day,ordered_at,NULL,sum(amount),sum(with_fee),count(*),min(free)
 FROM candidates WHERE length(ordered_at)=19 AND time(ordered_at) IS NOT NULL
 GROUP BY market,account,ordered_at HAVING count(*) BETWEEN 2 AND 100 AND (min(tracking)<>max(tracking) OR min(tracking)='');
CREATE INDEX batches_key ON batches(market,day,total);
CREATE INDEX batches_local ON batches(market,bank_day,total);
WITH possible AS (
 SELECT b.*,d.payment,d.price,d.free AND d.eligible AS usable,
        count(*) OVER (PARTITION BY b.market,b.account,b.ordered_at,b.tracking) AS charges,
        count(*) OVER (PARTITION BY d.payment) AS groups_per_charge
 FROM batches b JOIN debits d ON d.market=b.market AND d.amount=b.total AND
      (d.day=b.day OR (d.day=b.bank_day AND (b.tracking IS NULL OR NOT EXISTS
        (SELECT 1 FROM debits k WHERE k.market=b.market AND k.day=b.day AND k.amount=b.total))))
 WHERE b.free AND NOT EXISTS(SELECT 1 FROM candidates o WHERE o.market=b.market AND o.day IN (d.day,b.day) AND o.amount=b.total)
), fractions AS (
 SELECT o.oid,p.payment,p.price,o.amount*p.price/p.total AS base,o.amount*p.price%p.total AS rem,
        count(*) OVER (PARTITION BY o.oid) AS alternatives
 FROM possible p JOIN candidates o ON o.market=p.market AND o.account=p.account AND o.ordered_at=p.ordered_at AND (p.tracking IS NULL OR o.tracking=p.tracking)
 WHERE p.charges=1 AND p.groups_per_charge=1 AND p.usable AND p.price BETWEEN p.n AND 9000000000
 AND NOT EXISTS(SELECT 1 FROM assignments a WHERE a.payment=p.payment)
 AND NOT EXISTS(SELECT 1 FROM candidates k JOIN debits d ON d.market=k.market AND d.amount=k.amount AND d.day IN (k.day,k.bank_day)
                WHERE k.market=p.market AND k.account=p.account AND k.ordered_at=p.ordered_at AND (p.tracking IS NULL OR k.tracking=p.tracking))
 AND (p.tracking IS NOT NULL OR NOT EXISTS(
      SELECT 1 FROM candidates k JOIN debits d ON d.market=k.market AND d.amount=k.with_fee AND d.day IN (k.day,k.bank_day)
      WHERE k.market=p.market AND k.account=p.account AND k.ordered_at=p.ordered_at))
), parts AS (
 SELECT oid,payment,base+(row_number() OVER (PARTITION BY payment ORDER BY rem DESC,oid)
       <=price-sum(base) OVER (PARTITION BY payment)) AS share FROM fractions
 WHERE payment IN (SELECT payment FROM fractions GROUP BY payment HAVING max(alternatives)=1)
)
INSERT INTO assignments
 SELECT oid,payment,'split',share FROM parts
 WHERE payment NOT IN (SELECT payment FROM parts WHERE share<=0);

-- Last resort: some payment services include exactly 3% in the CNY debit.
-- Compare integer hundredths, rounding either once or per order in a batch.
-- Reserve every possible exact match, even ambiguous or manually priced ones.
WITH targets AS (
 SELECT market,account,oid,ordered_at,tracking,day,bank_day,amount AS total,with_fee,1 AS n,free FROM candidates
 UNION ALL
 SELECT market,account,NULL,ordered_at,tracking,day,bank_day,total,with_fee,n,free FROM batches
), charges AS MATERIALIZED (
 SELECT market,day,amount,min(payment) AS payment,min(price) AS price,count(*) AS copies,min(eligible AND free) AS usable
 FROM debits GROUP BY market,day,amount
), options AS (
 SELECT t.*,d.payment,d.price,d.day AS paid_day,d.copies,d.usable,
        count(*) OVER (PARTITION BY d.payment) AS choices
 FROM targets t JOIN charges d ON d.market=t.market AND d.day IN (t.day,t.bank_day)
   AND d.amount IN (t.with_fee,(t.total*103+50)/100) AND d.amount>t.total
 WHERE NOT EXISTS(SELECT 1 FROM candidates k WHERE k.market=d.market AND k.amount=d.amount AND (k.day=d.day OR k.bank_day=d.day))
 AND NOT EXISTS(SELECT 1 FROM batches b WHERE b.market=d.market AND b.total=d.amount AND (b.day=d.day OR b.bank_day=d.day))
 AND NOT EXISTS(SELECT 1 FROM debits x WHERE x.market=t.market AND x.day IN (t.day,t.bank_day) AND x.amount=t.total)
), members AS (
 SELECT o.oid,p.payment,p.price,p.n,p.total,p.day,p.paid_day,
        p.choices=1 AND p.copies=1 AND p.usable AND p.free AND o.free
        AND NOT EXISTS(SELECT 1 FROM assignments a WHERE a.oid=o.oid OR a.payment=p.payment)
        AND NOT EXISTS(SELECT 1 FROM debits x WHERE x.market=o.market AND x.day IN (o.day,o.bank_day) AND x.amount=o.amount) AS ok,
        o.amount,count(*) OVER (PARTITION BY o.oid) AS alternatives
 FROM options p JOIN candidates o ON o.market=p.market AND o.account=p.account AND o.ordered_at=p.ordered_at AND
      (p.oid=o.oid OR (p.oid IS NULL AND (p.tracking IS NULL OR p.tracking=o.tracking)))
), fractions AS (
 SELECT *,CASE WHEN n=1 THEN price ELSE amount*price/total END AS base,
        CASE WHEN n=1 THEN 0 ELSE amount*price%total END AS rem
 FROM members WHERE payment IN (
   SELECT payment FROM members GROUP BY payment
   HAVING min(ok AND alternatives=1) AND count(*)=max(n) AND (max(n)=1 OR max(price) BETWEEN max(n) AND 9000000000)
 )
), parts AS (
 SELECT oid,payment,CASE WHEN n>1 THEN 'split' WHEN day<>paid_day THEN 'previous' ELSE 'exact' END AS kind,
        base+(row_number() OVER (PARTITION BY payment ORDER BY rem DESC,oid)
        <=price-sum(base) OVER (PARTITION BY payment)) AS share FROM fractions
)
INSERT INTO assignments SELECT oid,payment,kind,share FROM parts
 WHERE payment NOT IN (SELECT payment FROM parts WHERE share<=0);

-- A 1688 USD debit has no comparable CNY price. Count BOTH directions
-- before filtering occupied rows. A second charge (even CNY), account or
-- order must never make a free row look unique. One external order may
-- have several lines and its lines may have multiple physical allocations.
WITH shop_orders AS (
 SELECT account,external_id,day,bank_day,count(*) AS n,sum(amount) AS total,min(free) AS usable
 FROM candidates WHERE market='1688' GROUP BY account,external_id,day,bank_day
), possible AS (
 SELECT o.*,d.id AS payment,d.day AS paid_day,-d.byn AS price,
        d.source=4 AND d.retail=1 AND d.fee=0 AND d.byn<0 AS eligible,
        count(*) OVER (PARTITION BY o.account,o.external_id) AS payments,
        count(*) OVER (PARTITION BY d.id) AS orders
 FROM shop_orders o JOIN bank_operations d ON d.day IN (o.day,o.bank_day)
 WHERE d.source IN (3,4) AND d.amount<0
), unique_pairs AS (
 SELECT p.* FROM possible p
 WHERE p.orders=1 AND p.payments=1 AND p.usable AND p.eligible
 AND (p.n=1 OR p.price BETWEEN p.n AND 9000000000)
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
INSERT INTO assignments SELECT oid,payment,kind,share FROM parts
 WHERE payment NOT IN (SELECT payment FROM parts WHERE share<=0);

INSERT INTO bank_links(order_id,payment,kind,share) SELECT oid,payment,kind,share FROM assignments;
INSERT INTO bank_markups(payment,base_cny)
 SELECT a.payment,sum(o.amount) FROM assignments a JOIN candidates o USING(oid) JOIN debits d USING(payment)
 GROUP BY a.payment HAVING sum(o.amount)<d.amount;
UPDATE orders SET cost=a.share,currency='BYN' FROM assignments a WHERE orders.id=a.oid AND orders.cost IS NULL;
DROP TABLE assignments;
DROP TABLE candidates;
DROP TABLE debits;
DROP TABLE batches;
