-- Unassigned purchases have no recipient report. Position is the rowid
-- and already orders equal keys in this index.
CREATE INDEX IF NOT EXISTS orders_recipient ON orders(who) WHERE who<>'';
-- Keep former recipients available even after reassigning their last order.
CREATE TABLE IF NOT EXISTS recipients(
 name TEXT PRIMARY KEY CHECK(length(name) BETWEEN 1 AND 64)
) STRICT;
-- Skip equal keys in the index before trimming and rejecting blanks.
INSERT OR IGNORE INTO recipients(name)
 SELECT trim(who) FROM (SELECT DISTINCT who FROM orders WHERE who<>'') WHERE trim(who)<>'';
CREATE TRIGGER IF NOT EXISTS recipient_on_import AFTER INSERT ON orders
 WHEN trim(new.who)<>''
 BEGIN INSERT OR IGNORE INTO recipients(name) VALUES(trim(new.who)); END;
CREATE TRIGGER IF NOT EXISTS recipient_on_change AFTER UPDATE OF who ON orders
 WHEN new.who<>old.who AND trim(new.who)<>''
 BEGIN INSERT OR IGNORE INTO recipients(name) VALUES(trim(new.who)); END;

-- Money received from the recipient, independently of bank charges on orders.
CREATE TABLE IF NOT EXISTS recipient_payments(
 id INTEGER PRIMARY KEY,
 name TEXT NOT NULL REFERENCES recipients(name) ON UPDATE CASCADE ON DELETE RESTRICT,
 day TEXT NOT NULL CHECK(length(day)=10),
 amount INTEGER NOT NULL CHECK(amount BETWEEN -99999999999 AND 99999999999 AND amount<>0),
 note TEXT NOT NULL DEFAULT '' CHECK(length(note)<=160)
) STRICT;
CREATE INDEX IF NOT EXISTS payments_by_person ON recipient_payments(name,day);
