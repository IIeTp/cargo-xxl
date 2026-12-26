CREATE TABLE IF NOT EXISTS loads(
 id INTEGER PRIMARY KEY,
 name TEXT NOT NULL UNIQUE CHECK(length(name) BETWEEN 1 AND 64),
 status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','closed','delivered')),
 created TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
 closed TEXT,
 delivered TEXT,
 gross INTEGER, tare INTEGER, charge INTEGER,
 CHECK((gross IS NULL AND tare IS NULL AND charge IS NULL) OR
       (gross IS NOT NULL AND gross BETWEEN 1 AND 999999999 AND
        tare IS NOT NULL AND tare BETWEEN 0 AND gross-1 AND
        charge IS NOT NULL AND charge BETWEEN 0 AND 999999999)),
 CHECK((closed IS NULL)=(status='open') AND (delivered IS NOT NULL)=(status='delivered'))
) STRICT;
-- A saved recipient link may refer to a removed load. Do not recycle its ID.
CREATE TABLE IF NOT EXISTS load_history(
 singleton INTEGER PRIMARY KEY CHECK(singleton=1), last_deleted INTEGER NOT NULL
) STRICT;
CREATE TRIGGER IF NOT EXISTS reserve_load_id AFTER DELETE ON loads BEGIN
 INSERT INTO load_history VALUES(1,old.id)
 ON CONFLICT(singleton) DO UPDATE SET last_deleted=max(last_deleted,old.id);
END;
CREATE TABLE IF NOT EXISTS load_items(
 order_id TEXT PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
 load_id INTEGER NOT NULL REFERENCES loads(id)
) STRICT;
CREATE INDEX IF NOT EXISTS items_by_load ON load_items(load_id);
-- The carrier's USD invoice is independent of the actual payment in BYN.
CREATE TABLE IF NOT EXISTS waybills(
 load_id INTEGER PRIMARY KEY REFERENCES loads(id) ON DELETE CASCADE,
 carrier TEXT NOT NULL, number TEXT NOT NULL, details TEXT NOT NULL,
 UNIQUE(carrier,number)
) STRICT;
CREATE INDEX IF NOT EXISTS parcel_tracking ON orders(upper(replace(trim(tracking),'-',''))) WHERE cny IS NOT NULL;

-- Only the original, single-batch database has version 1. Its existing
-- charge, rounding groups and order sequence must survive the upgrade.
INSERT INTO loads(id,name,gross,tare,charge)
 SELECT 1,'Первая партия',gross,tare,charge FROM shipment
 WHERE (SELECT user_version FROM pragma_user_version)=1
   AND EXISTS(SELECT 1 FROM orders WHERE cny IS NOT NULL);
INSERT INTO load_items(order_id,load_id)
 SELECT id,1 FROM orders WHERE cny IS NOT NULL AND (SELECT user_version FROM pragma_user_version)=1;
