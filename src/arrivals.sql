-- Independent of order edits and of the delivery status of a consolidated load.
-- The receipt ID lets a correction target exactly the scan the operator saw.
CREATE TABLE IF NOT EXISTS parcel_arrivals(
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 tracking TEXT NOT NULL UNIQUE CHECK(length(tracking) BETWEEN 1 AND 64),
 stamp TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
) STRICT;

-- Manual items share a physical parcel before its label is known.
CREATE TABLE IF NOT EXISTS manual_items(
 order_id TEXT PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
 batch TEXT NOT NULL, shop TEXT NOT NULL, reference TEXT NOT NULL, product TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS manual_batch ON manual_items(batch);
-- Reads that need both a purchase and its key can scan orders just once.
CREATE VIEW IF NOT EXISTS order_parcels AS
 SELECT orders.*,coalesce(nullif(upper(replace(trim(tracking),'-','')),''),'@'||coalesce(
        (SELECT batch FROM manual_items WHERE order_id=id),id)) AS parcel
 FROM orders;
CREATE VIEW IF NOT EXISTS parcel_keys AS
 SELECT id AS order_id,parcel FROM order_parcels
 WHERE cny IS NOT NULL OR id IN (SELECT order_id FROM manual_items);
-- Bind seed to a purchase ID. Probe the tracking, ID and manual batch
-- indexes, then check eligibility and the canonical key. A real label
-- can coincide with the synthetic @key of an untracked purchase or batch.
-- DISTINCT keeps the selected key in a coroutine for all three probes.
CREATE VIEW IF NOT EXISTS parcel_neighbours AS
 SELECT src.order_id AS seed,o.id AS order_id
 FROM (SELECT DISTINCT order_id,parcel FROM parcel_keys) src
 CROSS JOIN order_parcels o ON (
   upper(replace(trim(o.tracking),'-',''))=src.parcel
   OR (substr(src.parcel,1,1)='@' AND o.id=substr(src.parcel,2))
   OR (substr(src.parcel,1,1)='@' AND o.id IN (
         SELECT order_id FROM manual_items WHERE batch=substr(src.parcel,2)))
 )
 WHERE o.parcel=src.parcel AND (o.cny IS NOT NULL OR o.id IN (SELECT order_id FROM manual_items));
CREATE TABLE IF NOT EXISTS parcel_statuses(
 tracking TEXT PRIMARY KEY,
 status TEXT NOT NULL CHECK(status IN ('waiting','transit','arrived','delivered','cancelled','returned','lost'))
) STRICT;

-- A scan can advance an active parcel, not reopen a final one.
CREATE TRIGGER IF NOT EXISTS parcel_scan AFTER INSERT ON parcel_arrivals BEGIN
 UPDATE parcel_statuses SET status='arrived' WHERE tracking=new.tracking AND status IN ('waiting','transit');
END;
CREATE TRIGGER IF NOT EXISTS parcel_undo AFTER DELETE ON parcel_arrivals BEGIN
 UPDATE parcel_statuses SET status='transit' WHERE tracking=old.tracking AND status='arrived';
END;

-- If the last order on a key acquires a corrected tracking number, keep
-- its manual state and any receipt together. Conflicting keys fail atomically.
CREATE TRIGGER IF NOT EXISTS parcel_rekey AFTER UPDATE OF tracking ON orders
 WHEN old.tracking<>new.tracking AND old.cny IS NOT NULL
 AND NOT EXISTS(SELECT 1 FROM manual_items WHERE order_id=old.id)
 BEGIN
 UPDATE parcel_statuses SET tracking=(SELECT parcel FROM parcel_keys WHERE order_id=new.id)
 WHERE tracking=coalesce(nullif(upper(replace(trim(old.tracking),'-','')),''),'@'||old.id)
 -- Synthetic keys can use an order ID or a manual batch. For carrier
 -- labels, remove TEXT affinity with unary + so the expression index
 -- also works when the lookup key comes from a column.
 AND CASE WHEN parcel_statuses.tracking GLOB '@*'
     THEN NOT EXISTS(SELECT 1 FROM parcel_keys WHERE parcel=parcel_statuses.tracking)
     ELSE NOT EXISTS(SELECT 1 FROM orders o
                     WHERE upper(replace(trim(o.tracking),'-',''))=+parcel_statuses.tracking
                       AND (o.cny IS NOT NULL OR o.id IN (SELECT order_id FROM manual_items)))
     END;
END;
CREATE TRIGGER IF NOT EXISTS parcel_rekey_receipt AFTER UPDATE OF tracking ON parcel_statuses BEGIN
 SELECT raise(ABORT,'conflicting receipt') WHERE EXISTS(SELECT 1 FROM parcel_arrivals WHERE tracking=new.tracking);
 UPDATE parcel_arrivals SET tracking=new.tracking WHERE tracking=old.tracking;
END;
