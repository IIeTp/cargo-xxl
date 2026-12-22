-- Start with exact operation dates. Keep paid and manually edited orders in
-- candidate counts so their transactions cannot be reused for a different order.
CREATE TEMP TABLE candidates AS
 SELECT id AS oid, ordered_at, substr(ordered_at,1,10) AS day, date(ordered_at,'-5 hours') AS bank_day, tracking,
        cny AS amount, cost IS NULL AND l.order_id IS NULL AS free
 FROM orders LEFT JOIN bank_links l ON l.order_id=orders.id WHERE cny>0;
CREATE INDEX candidates_key ON candidates(day,amount);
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

-- A combined payment must cover the entire group sharing the order timestamp
-- and tracking number. Do not infer arbitrary subsets from coincident amounts.
WITH batches AS (
 SELECT day,bank_day,ordered_at,tracking,sum(amount) AS total,count(*) AS n
 FROM candidates GROUP BY ordered_at,tracking
 HAVING tracking<>'' AND count(*) BETWEEN 2 AND 100 AND min(free)
), possible AS (
 SELECT b.*,d.payment,d.price,d.free AND d.eligible AS usable,
        count(*) OVER (PARTITION BY b.ordered_at,b.tracking) AS charges,
        count(*) OVER (PARTITION BY d.payment) AS groups_per_charge
 FROM batches b JOIN debits d ON d.amount=b.total AND
      (d.day=b.day OR (d.day=b.bank_day AND NOT EXISTS
        (SELECT 1 FROM debits k WHERE k.day=b.day AND k.amount=b.total)))
 WHERE NOT EXISTS(SELECT 1 FROM candidates o WHERE o.day IN (d.day,b.day) AND o.amount=b.total)
), fractions AS (
 SELECT o.oid,p.payment,p.price,o.amount*p.price/p.total AS base,o.amount*p.price%p.total AS rem
 FROM possible p JOIN candidates o USING(ordered_at,tracking)
 WHERE p.charges=1 AND p.groups_per_charge=1 AND p.usable AND p.price BETWEEN p.n AND 9000000000
 AND NOT EXISTS(SELECT 1 FROM assignments a WHERE a.payment=p.payment)
 AND NOT EXISTS(SELECT 1 FROM candidates k JOIN debits d ON d.amount=k.amount AND d.day IN (k.day,k.bank_day)
                WHERE k.ordered_at=p.ordered_at AND k.tracking=p.tracking)
), parts AS (
 SELECT oid,payment,base+(row_number() OVER (PARTITION BY payment ORDER BY rem DESC,oid)
       <=price-sum(base) OVER (PARTITION BY payment)) AS share FROM fractions
)
INSERT INTO assignments
 SELECT oid,payment,'split',share FROM parts
 WHERE payment NOT IN (SELECT payment FROM parts WHERE share<=0);

INSERT INTO bank_links(order_id,payment,kind,share) SELECT oid,payment,kind,share FROM assignments;
UPDATE orders SET cost=a.share,currency='BYN' FROM assignments a WHERE orders.id=a.oid AND orders.cost IS NULL;
DROP TABLE assignments;
DROP TABLE candidates;
DROP TABLE debits;
