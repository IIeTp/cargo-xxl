-- Start with exact operation dates. Keep paid and manually edited orders in
-- candidate counts so their transactions cannot be reused for a different order.
CREATE TEMP TABLE candidates AS
 SELECT id AS oid, ordered_at, substr(ordered_at,1,10) AS day, date(ordered_at,'-5 hours') AS bank_day, tracking,
        cny AS amount, (cny*103+50)/100 AS with_fee, cost IS NULL AND l.order_id IS NULL AS free
 FROM orders LEFT JOIN bank_links l ON l.order_id=orders.id WHERE cny>0
 -- Only confirmed Pinduoduo debits enter this automatic matcher.
 AND id NOT GLOB 'tb-*' AND id NOT GLOB 'a8-*' AND id NOT GLOB 'mp-*';
CREATE INDEX candidates_key ON candidates(day,amount);
CREATE INDEX candidates_local ON candidates(bank_day,amount);
CREATE INDEX candidates_group ON candidates(ordered_at,tracking);
CREATE TEMP TABLE debits AS
 SELECT id AS payment,day,-cny AS amount,-byn AS price,
        fee=0 AND retail=1 AND byn<0 AS eligible,
        NOT EXISTS(SELECT 1 FROM bank_links WHERE payment=bank_cny.id) AS free
 FROM bank_cny WHERE pdd=1 AND cny<0;
CREATE INDEX debits_key ON debits(day,amount);
CREATE TEMP TABLE assignments(oid TEXT PRIMARY KEY,payment INTEGER,kind TEXT,share INTEGER) STRICT;
CREATE INDEX assignment_payment ON assignments(payment);

-- Repeated totals can be paired only if every possible pairing has the same price.
-- Rank unassigned rows first so later imports keep existing pairs intact.
WITH purchases AS (
 SELECT *,count(*) OVER w AS n,sum(free) OVER w AS remaining,
        row_number() OVER (w ORDER BY free DESC,ordered_at,oid) AS rn
 FROM candidates WINDOW w AS (PARTITION BY day,amount)
), charges AS (
 SELECT *,count(*) OVER w AS n,sum(free) OVER w AS remaining,
        row_number() OVER (w ORDER BY free DESC,payment) AS rn,
        min(price) OVER w AS lo,max(price) OVER w AS hi,min(eligible) OVER w AS usable
 FROM debits WINDOW w AS (PARTITION BY day,amount)
)
INSERT INTO assignments
 SELECT o.oid,d.payment,CASE WHEN o.n=1 THEN 'exact' ELSE 'repeat' END,d.price
 FROM purchases o JOIN charges d USING(day,amount,n,remaining,rn)
 WHERE d.usable AND o.free AND d.free AND d.lo=d.hi;

-- Pinduoduo stores Chinese local time (UTC+8). Minsk is five hours behind.
-- Only an unmatched, unique early-morning purchase can cross midnight.
WITH local_day AS (
 SELECT * FROM candidates WHERE bank_day<>day
), options AS (
 SELECT o.oid,d.payment,d.price,o.free AND d.free AND d.eligible AS usable,
        count(*) OVER (PARTITION BY o.bank_day,o.amount) AS n
 FROM local_day o JOIN debits d ON d.day=o.bank_day AND d.amount=o.amount
 WHERE NOT EXISTS(SELECT 1 FROM candidates k WHERE k.day=d.day AND k.amount=d.amount)
 AND NOT EXISTS(SELECT 1 FROM debits k WHERE k.day=o.day AND k.amount=o.amount)
 AND NOT EXISTS(SELECT 1 FROM assignments a WHERE a.oid=o.oid)
 AND NOT EXISTS(SELECT 1 FROM assignments a WHERE a.payment=d.payment)
)
INSERT INTO assignments SELECT oid,payment,'previous',price FROM options WHERE usable AND n=1;

-- One checkout can be dispatched in several parcels. NULL denotes the whole
-- checkout at one exact second, never an arbitrary subset of same-day orders.
-- Retain track-specific groups for separate payments made at the same second.
CREATE TEMP TABLE batches AS
 SELECT day,bank_day,ordered_at,tracking,sum(amount) AS total,sum(with_fee) AS with_fee,count(*) AS n,min(free) AS free
 FROM candidates GROUP BY ordered_at,tracking
 HAVING tracking<>'' AND count(*) BETWEEN 2 AND 100
 UNION ALL
 SELECT day,bank_day,ordered_at,NULL,sum(amount),sum(with_fee),count(*),min(free)
 FROM candidates WHERE length(ordered_at)=19 AND time(ordered_at) IS NOT NULL
 GROUP BY ordered_at HAVING count(*) BETWEEN 2 AND 100 AND (min(tracking)<>max(tracking) OR min(tracking)='');
CREATE INDEX batches_key ON batches(day,total);
CREATE INDEX batches_local ON batches(bank_day,total);
WITH possible AS (
 SELECT b.*,d.payment,d.price,d.free AND d.eligible AS usable,
        count(*) OVER (PARTITION BY b.ordered_at,b.tracking) AS charges,
        count(*) OVER (PARTITION BY d.payment) AS groups_per_charge
 FROM batches b JOIN debits d ON d.amount=b.total AND
      (d.day=b.day OR (d.day=b.bank_day AND (b.tracking IS NULL OR NOT EXISTS
        (SELECT 1 FROM debits k WHERE k.day=b.day AND k.amount=b.total))))
 WHERE b.free AND NOT EXISTS(SELECT 1 FROM candidates o WHERE o.day IN (d.day,b.day) AND o.amount=b.total)
), fractions AS (
 SELECT o.oid,p.payment,p.price,o.amount*p.price/p.total AS base,o.amount*p.price%p.total AS rem,
        count(*) OVER (PARTITION BY o.oid) AS alternatives
 FROM possible p JOIN candidates o ON o.ordered_at=p.ordered_at AND (p.tracking IS NULL OR o.tracking=p.tracking)
 WHERE p.charges=1 AND p.groups_per_charge=1 AND p.usable AND p.price BETWEEN p.n AND 9000000000
 AND NOT EXISTS(SELECT 1 FROM assignments a WHERE a.payment=p.payment)
 AND NOT EXISTS(SELECT 1 FROM candidates k JOIN debits d ON d.amount=k.amount AND d.day IN (k.day,k.bank_day)
                WHERE k.ordered_at=p.ordered_at AND (p.tracking IS NULL OR k.tracking=p.tracking))
 AND (p.tracking IS NOT NULL OR NOT EXISTS(
      SELECT 1 FROM candidates k JOIN debits d ON d.amount=k.with_fee AND d.day IN (k.day,k.bank_day)
      WHERE k.ordered_at=p.ordered_at))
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
 SELECT oid,ordered_at,tracking,day,bank_day,amount AS total,with_fee,1 AS n,free FROM candidates
 UNION ALL
 SELECT NULL,ordered_at,tracking,day,bank_day,total,with_fee,n,free FROM batches
), charges AS MATERIALIZED (
 SELECT day,amount,min(payment) AS payment,min(price) AS price,count(*) AS copies,min(eligible AND free) AS usable
 FROM debits GROUP BY day,amount
), options AS (
 SELECT t.*,d.payment,d.price,d.day AS paid_day,d.copies,d.usable,
        count(*) OVER (PARTITION BY d.payment) AS choices
 FROM targets t JOIN charges d ON d.day IN (t.day,t.bank_day)
   AND d.amount IN (t.with_fee,(t.total*103+50)/100) AND d.amount>t.total
 WHERE NOT EXISTS(SELECT 1 FROM candidates k WHERE k.amount=d.amount AND (k.day=d.day OR k.bank_day=d.day))
 AND NOT EXISTS(SELECT 1 FROM batches b WHERE b.total=d.amount AND (b.day=d.day OR b.bank_day=d.day))
 AND NOT EXISTS(SELECT 1 FROM debits x WHERE x.day IN (t.day,t.bank_day) AND x.amount=t.total)
), members AS (
 SELECT o.oid,p.payment,p.price,p.n,p.total,p.day,p.paid_day,
        p.choices=1 AND p.copies=1 AND p.usable AND p.free AND o.free
        AND NOT EXISTS(SELECT 1 FROM assignments a WHERE a.oid=o.oid OR a.payment=p.payment)
        AND NOT EXISTS(SELECT 1 FROM debits x WHERE x.day IN (o.day,o.bank_day) AND x.amount=o.amount) AS ok,
        o.amount,count(*) OVER (PARTITION BY o.oid) AS alternatives
 FROM options p JOIN candidates o ON o.ordered_at=p.ordered_at AND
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

INSERT INTO bank_links(order_id,payment,kind,share) SELECT oid,payment,kind,share FROM assignments;
INSERT INTO bank_markups(payment,base_cny)
 SELECT a.payment,sum(o.amount) FROM assignments a JOIN candidates o USING(oid) JOIN debits d USING(payment)
 GROUP BY a.payment HAVING sum(o.amount)<d.amount;
UPDATE orders SET cost=a.share,currency='BYN' FROM assignments a WHERE orders.id=a.oid AND orders.cost IS NULL;
DROP TABLE assignments;
DROP TABLE candidates;
DROP TABLE debits;
DROP TABLE batches;
