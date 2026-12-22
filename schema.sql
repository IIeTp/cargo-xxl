PRAGMA user_version=1;
CREATE TABLE shipment (
 id INTEGER PRIMARY KEY CHECK(id=1),
 version INTEGER NOT NULL DEFAULT 1,
 gross INTEGER NOT NULL CHECK(gross BETWEEN 1 AND 999999999),
 tare INTEGER NOT NULL CHECK(tare >= 0 AND tare < gross),
 charge INTEGER NOT NULL CHECK(charge BETWEEN 0 AND 999999999),
 sample TEXT NOT NULL
) STRICT;
CREATE TABLE orders (
 position INTEGER PRIMARY KEY,
 id TEXT NOT NULL UNIQUE,
 ordered_at TEXT NOT NULL, title TEXT NOT NULL, variant TEXT NOT NULL,
 original TEXT NOT NULL, sku TEXT NOT NULL, qty INTEGER NOT NULL CHECK(qty>0),
 cny INTEGER CHECK(cny>=0),
 carrier TEXT NOT NULL, tracking TEXT NOT NULL, image_path TEXT NOT NULL,
 who TEXT NOT NULL DEFAULT '' CHECK(length(who)<=64),
 grams INTEGER CHECK(grams BETWEEN 1 AND 999999999),
 cost INTEGER CHECK(cost BETWEEN 1 AND 99999999999),
 currency TEXT,
 CHECK((currency IS NULL AND cost IS NULL) OR (cost IS NOT NULL AND currency IS NOT NULL AND length(currency)=3))
) STRICT;
CREATE INDEX orders_tracking ON orders(tracking);
CREATE INDEX orders_recipient ON orders(who,position);
