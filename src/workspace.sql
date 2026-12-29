CREATE TABLE IF NOT EXISTS profiles(
 name TEXT PRIMARY KEY REFERENCES recipients(name) ON DELETE CASCADE ON UPDATE CASCADE,
 display TEXT NOT NULL CHECK(length(display) BETWEEN 1 AND 64),
 token TEXT UNIQUE
) STRICT;
INSERT OR IGNORE INTO profiles(name,display) SELECT name,name FROM recipients;
CREATE TRIGGER IF NOT EXISTS new_profile AFTER INSERT ON recipients BEGIN
 INSERT INTO profiles(name,display) VALUES(new.name,new.name);
END;
CREATE TABLE IF NOT EXISTS pdd_details(
 order_id TEXT PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
 -- SQLite builds a temporary index for a long IN list in a row CHECK.
 stage TEXT NOT NULL DEFAULT '' CHECK(stage='transit' OR stage='signed' OR stage='' OR stage='waiting' OR stage='completed'),
 goods_id TEXT NOT NULL DEFAULT '', sku_id TEXT NOT NULL DEFAULT ''
) STRICT, WITHOUT ROWID;
-- Cover the predicate as well as the ordered IDs. With WITHOUT ROWID an
-- ID-only index can still cause one primary-key lookup per finished order.
CREATE INDEX IF NOT EXISTS pdd_finished ON pdd_details(order_id,stage) WHERE stage IN ('signed','completed');
CREATE TRIGGER IF NOT EXISTS localize_new_order AFTER INSERT ON orders
 WHEN new.title GLOB '*[А-Яа-яЁё]*' OR new.variant GLOB '*[А-Яа-яЁё]*' BEGIN
 INSERT INTO order_localization(order_id,title_ru,variant_ru)
 VALUES(new.id,new.title GLOB '*[А-Яа-яЁё]*',new.variant GLOB '*[А-Яа-яЁё]*');
END;
CREATE TRIGGER IF NOT EXISTS localize_imported_text AFTER UPDATE OF title,variant ON orders
 WHEN (new.title<>old.title AND new.title GLOB '*[А-Яа-яЁё]*') OR
      (new.variant<>old.variant AND new.variant GLOB '*[А-Яа-яЁё]*') BEGIN
 INSERT INTO order_localization(order_id,title_ru,variant_ru)
 VALUES(new.id,new.title GLOB '*[А-Яа-яЁё]*',new.variant GLOB '*[А-Яа-яЁё]*')
 ON CONFLICT(order_id) DO UPDATE SET title_ru=title_ru OR excluded.title_ru,
   variant_ru=variant_ru OR excluded.variant_ru;
END;
-- Share the parcel decision between the full catalog and the extension.
CREATE VIEW IF NOT EXISTS parcel_sync AS
 SELECT o.*,
        CASE WHEN NOT EXISTS(SELECT 1 FROM parcel_statuses) AND NOT EXISTS(SELECT 1 FROM parcel_arrivals) THEN 1
             -- Normalize the tracking number once. A receipt suffices even
             -- when the parcel status is missing or still in transit.
             ELSE (SELECT CASE WHEN parcel_key IN (SELECT tracking FROM parcel_arrivals) THEN 0
                               ELSE NOT EXISTS(SELECT 1 FROM parcel_statuses s WHERE s.tracking=parcel_key
                                   AND s.status IN ('arrived','delivered','returned','lost','cancelled')) END
                   FROM (SELECT o.parcel AS parcel_key))
        END AS pending
 FROM order_parcels o;
-- The UI also needs the metadata and the load ID from these joins.
CREATE VIEW IF NOT EXISTS order_sync AS
 SELECT o.*,i.load_id,coalesce(d.stage,'') AS stage,
        coalesce(d.goods_id,'') AS goods_id,coalesce(d.sku_id,'') AS sku_id,
        CASE WHEN o.cny IS NULL OR l.status='delivered' OR d.stage IN ('signed','completed') THEN 0
             ELSE o.pending END AS refresh
 FROM parcel_sync o LEFT JOIN pdd_details d ON d.order_id=o.id
 LEFT JOIN load_items i ON i.order_id=o.id LEFT JOIN loads l ON l.id=i.load_id;
CREATE VIEW IF NOT EXISTS pdd_sync AS
 SELECT id,substr(ordered_at,1,10) AS day,stage,goods_id,sku_id,refresh FROM order_sync;

-- The extension does not need the metadata or the load itself. Collect
-- terminal IDs once instead of looking up both records for every box.
CREATE VIEW IF NOT EXISTS extension_sync AS
 SELECT o.position,o.id,substr(o.ordered_at,1,10) AS day,
       CASE WHEN o.cny IS NULL OR f.order_id IS NOT NULL
              OR o.id IN (SELECT order_id FROM pdd_details WHERE stage IN ('signed','completed'))
              OR o.id IN (SELECT i.order_id FROM loads l CROSS JOIN load_items i ON i.load_id=l.id
                          WHERE l.status='delivered')
            THEN 0 ELSE o.pending END AS refresh,
       f.order_id IS NOT NULL AS refunded
 FROM parcel_sync o LEFT JOIN pdd_refunds f ON f.order_id=o.id
 WHERE o.id NOT IN (SELECT order_id FROM manual_items);

-- Commercial identity stays stable when an item is shipped in several boxes.
-- orders is the existing cost/weight ledger. Each allocation points to one
-- ledger row and therefore participates in the same scan, load and debt logic.
CREATE INDEX IF NOT EXISTS orders_without_cny ON orders(id) WHERE cny IS NULL;
CREATE TABLE IF NOT EXISTS market_lines(
 id TEXT PRIMARY KEY,
 market TEXT NOT NULL CHECK(market='1688' OR market='taobao' OR market='dewu'),
 account TEXT NOT NULL,
 external_id TEXT NOT NULL,
 line_id TEXT NOT NULL,
 UNIQUE(market,account,external_id,line_id)
) STRICT;
CREATE TABLE IF NOT EXISTS market_allocations(
 order_id TEXT PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
 line TEXT NOT NULL REFERENCES market_lines(id),
 part INTEGER NOT NULL CHECK(part BETWEEN 1 AND 100),
 UNIQUE(line,part)
) STRICT;
-- While other boxes of a commercial line still exist, keep only the missing
-- quantity and slot for rounding. A sync must not reassign the full price to
-- the remaining boxes. The last deletion forgets the entire line.
CREATE TABLE IF NOT EXISTS market_omissions(
 line TEXT NOT NULL REFERENCES market_lines(id) ON DELETE CASCADE,
 part INTEGER NOT NULL CHECK(part BETWEEN 1 AND 100),
 qty INTEGER NOT NULL CHECK(qty>0),
 PRIMARY KEY(line,part)
) STRICT;
