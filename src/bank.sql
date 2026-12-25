-- Minimal CNY records only. Copies preserve multiplicity in overlapping statements.
CREATE TABLE IF NOT EXISTS bank_cny(
 id INTEGER PRIMARY KEY,
 day TEXT NOT NULL, posted TEXT NOT NULL,
 cny INTEGER NOT NULL, byn INTEGER NOT NULL, fee INTEGER NOT NULL,
 retail INTEGER NOT NULL, pdd INTEGER NOT NULL, copy INTEGER NOT NULL,
 UNIQUE(day,posted,cny,byn,fee,retail,pdd,copy)
) STRICT;
CREATE INDEX IF NOT EXISTS bank_day_amount ON bank_cny(day,cny);
CREATE TABLE IF NOT EXISTS bank_links(
 order_id TEXT PRIMARY KEY REFERENCES orders(id),
 payment INTEGER NOT NULL REFERENCES bank_cny(id),
 kind TEXT NOT NULL CHECK(kind IN ('exact','repeat','split','previous')),
 share INTEGER NOT NULL CHECK(share>0)
) STRICT;
CREATE INDEX IF NOT EXISTS bank_links_payment ON bank_links(payment);

-- Original purchase total at matching time. The bank's CNY, BYN and explicit
-- fee columns stay untouched, even when the merchant included a surcharge.
CREATE TABLE IF NOT EXISTS bank_markups(
 payment INTEGER PRIMARY KEY REFERENCES bank_cny(id) ON DELETE CASCADE,
 base_cny INTEGER NOT NULL CHECK(base_cny>0)
) STRICT;

-- A marketplace refund belongs to an order, not to all items in its parcel.
-- Keep this evidence even if a later import contains an older shipping status.
CREATE TABLE IF NOT EXISTS pdd_refunds(
 order_id TEXT PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE
) STRICT;

-- Derive the link again after overlapping statements. A new competing
-- operation must invalidate the inference, not silently choose another pair.
CREATE INDEX IF NOT EXISTS bank_amount_day ON bank_cny(cny,day) WHERE pdd=1;
CREATE VIEW IF NOT EXISTS bank_refunds AS
 SELECT d.id AS payment,c.id AS credit
 FROM pdd_refunds r JOIN orders o ON o.id=r.order_id
 JOIN bank_links l ON l.order_id=r.order_id AND l.kind<>'split'
 JOIN bank_cny d ON d.id=l.payment
 LEFT JOIN bank_markups m ON m.payment=d.id
 JOIN bank_cny c ON c.cny=-d.cny AND c.day>=d.day
 WHERE o.cny=coalesce(m.base_cny,-d.cny) AND d.pdd=1 AND d.retail=1 AND d.byn<0 AND d.fee=0
 AND c.pdd=1 AND c.byn>0 AND c.fee=0
 AND d.day IN (date(o.ordered_at),date(o.ordered_at,'-5 hours'))
 AND NOT EXISTS(SELECT 1 FROM bank_cny x WHERE x.pdd=1 AND x.cny=d.cny AND x.day<=c.day AND x.id<>d.id)
 AND NOT EXISTS(SELECT 1 FROM bank_cny x WHERE x.pdd=1 AND x.cny=c.cny AND x.day>=d.day AND x.id<>c.id);
