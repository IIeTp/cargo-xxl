-- Channel 0 is an old CNY row with no surviving merchant information.
-- Channel 1 keeps the original Pinduoduo key. Amounts are always in the
-- original currency, while byn holds the actual signed account turnover.
-- Channel 5 predates Dewu recognition. Keep new unknowns separate (7) so
-- another statement cannot turn an unrelated payment into a Dewu order.
CREATE VIEW IF NOT EXISTS bank_channels(source,market,unit) AS VALUES
 (0,'','CNY'),(1,'pdd','CNY'),(2,'taobao','CNY'),(3,'1688','CNY'),(4,'1688','USD'),
 (5,'','CNY'),(6,'dewu','CNY'),(7,'','CNY');
CREATE TABLE IF NOT EXISTS bank_operations(
 id INTEGER PRIMARY KEY,
 day TEXT NOT NULL, posted TEXT NOT NULL,
 amount INTEGER NOT NULL, byn INTEGER NOT NULL, fee INTEGER NOT NULL,
 retail INTEGER NOT NULL, source INTEGER NOT NULL, copy INTEGER NOT NULL,
 UNIQUE(day,posted,amount,byn,fee,retail,source,copy)
) STRICT;
CREATE INDEX IF NOT EXISTS bank_day_amount ON bank_operations(day,amount);
-- The rowid is the operation id, the second statement sort key.
CREATE INDEX IF NOT EXISTS bank_statement ON bank_operations(day);
CREATE INDEX IF NOT EXISTS bank_1688_debits ON bank_operations(day) WHERE source IN (3,4) AND amount<0;
CREATE INDEX IF NOT EXISTS bank_legacy ON bank_operations(day,posted,amount,byn,fee,retail,source,copy) WHERE source IN (0,5);
CREATE TABLE IF NOT EXISTS bank_links(
 order_id TEXT PRIMARY KEY REFERENCES orders(id),
 payment INTEGER NOT NULL REFERENCES bank_operations(id),
 kind TEXT NOT NULL CHECK(kind IN ('exact','repeat','split','previous')),
 share INTEGER NOT NULL CHECK(share>0)
) STRICT;
CREATE INDEX IF NOT EXISTS bank_links_payment ON bank_links(payment);
-- Check for pending purchases without scanning the full payment history.
CREATE INDEX IF NOT EXISTS orders_unpriced ON orders(cny) WHERE cny>0 AND cost IS NULL;

-- Original purchase total at matching time. The bank's CNY, BYN and explicit
-- fee columns stay untouched, even when the merchant included a surcharge.
CREATE TABLE IF NOT EXISTS bank_markups(
 payment INTEGER PRIMARY KEY REFERENCES bank_operations(id) ON DELETE CASCADE,
 base_cny INTEGER NOT NULL CHECK(base_cny>0)
) STRICT;

-- A marketplace refund belongs to an order, not to all items in its parcel.
-- Keep this evidence even if a later import contains an older shipping status.
CREATE TABLE IF NOT EXISTS pdd_refunds(
 order_id TEXT PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE
) STRICT;

-- Derive the link again after overlapping statements. A new competing
-- operation must invalidate the inference, not silently choose another pair.
CREATE INDEX IF NOT EXISTS bank_amount_day ON bank_operations(amount,day) WHERE source=1;
CREATE VIEW IF NOT EXISTS bank_refunds AS
 SELECT d.id AS payment,c.id AS credit
 -- A full statement iterates the marketplace refund keys. When checking
 -- a single debit, probe those same keys for just its linked purchases.
 FROM bank_links l JOIN orders o ON o.id=l.order_id
 JOIN bank_operations d ON d.id=l.payment
 LEFT JOIN bank_markups m ON m.payment=d.id
 -- At most one credit can qualify. The final NOT EXISTS still rejects
 -- every tie, even if a competing credit has a fee or another BYN value.
 JOIN bank_operations c ON c.id=(
   SELECT x.id FROM bank_operations x
   WHERE x.source=1 AND x.amount=-d.amount AND x.day>=d.day
   ORDER BY x.day LIMIT 1)
 WHERE l.order_id IN (SELECT order_id FROM pdd_refunds) AND l.kind<>'split'
 AND o.cny=coalesce(m.base_cny,-d.amount) AND d.source=1 AND d.retail=1 AND d.byn<0 AND d.fee=0
 AND c.source=1 AND c.byn>0 AND c.fee=0
 AND d.day IN (date(o.ordered_at),date(o.ordered_at,'-5 hours'))
 AND NOT EXISTS(SELECT 1 FROM bank_operations x WHERE x.source=1 AND x.amount=d.amount AND x.day<=c.day AND x.id<>d.id)
 AND NOT EXISTS(SELECT 1 FROM bank_operations x WHERE x.source=1 AND x.amount=c.amount AND x.day>=d.day AND x.id<>c.id);

-- A credit can cover parts of several purchases, including individual items
-- of a shared debit. The bank's original numbers and the debit stay intact.
CREATE TABLE IF NOT EXISTS bank_credit_links(
 credit INTEGER NOT NULL REFERENCES bank_operations(id) ON DELETE CASCADE,
 order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
 share INTEGER NOT NULL CHECK(share BETWEEN 1 AND 99999999999),
 full_refund INTEGER NOT NULL CHECK(full_refund IN (0,1)),
 PRIMARY KEY(credit,order_id)
) STRICT;
CREATE INDEX IF NOT EXISTS credit_by_item ON bank_credit_links(order_id);
CREATE UNIQUE INDEX IF NOT EXISTS one_final_credit ON bank_credit_links(order_id) WHERE full_refund=1;

-- Financial closure is per purchase, even for multiple goods on one label.
-- Only pdd_refunds represents evidence sent by the marketplace itself.
CREATE VIEW IF NOT EXISTS returned_orders AS
 SELECT order_id FROM pdd_refunds UNION SELECT order_id FROM bank_credit_links WHERE full_refund=1;

-- Resolve a manually allocated credit only once, even if a later import
-- adds the marketplace evidence that would otherwise infer the same link.
CREATE VIEW IF NOT EXISTS automatic_bank_refunds AS
 SELECT f.payment,f.credit FROM bank_refunds f
 WHERE NOT EXISTS(SELECT 1 FROM bank_credit_links) OR (
   NOT EXISTS(SELECT 1 FROM bank_credit_links r WHERE r.credit=f.credit)
   AND NOT EXISTS(SELECT 1 FROM bank_links b JOIN bank_credit_links r USING(order_id) WHERE b.payment=f.payment)
 );
