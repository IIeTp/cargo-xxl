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
 stage TEXT NOT NULL DEFAULT '' CHECK(stage IN ('','waiting','transit','signed','completed')),
 goods_id TEXT NOT NULL DEFAULT '', sku_id TEXT NOT NULL DEFAULT ''
) STRICT;
-- Localized display fields are independent of future marketplace snapshots.
CREATE TABLE IF NOT EXISTS order_localization(
 order_id TEXT PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
 title_ru INTEGER NOT NULL CHECK(title_ru IN(0,1)),
 variant_ru INTEGER NOT NULL CHECK(variant_ru IN(0,1))
) STRICT;
INSERT OR IGNORE INTO order_localization(order_id,title_ru,variant_ru)
 SELECT o.id,o.title GLOB '*[А-Яа-яЁё]*',o.variant GLOB '*[А-Яа-яЁё]*'
 FROM orders o
 WHERE NOT EXISTS (SELECT 1 FROM order_localization l WHERE l.order_id=o.id);
CREATE TRIGGER IF NOT EXISTS localize_new_order AFTER INSERT ON orders BEGIN
 INSERT INTO order_localization(order_id,title_ru,variant_ru)
 VALUES(new.id,new.title GLOB '*[А-Яа-яЁё]*',new.variant GLOB '*[А-Яа-яЁё]*');
END;
CREATE TRIGGER IF NOT EXISTS localize_imported_text AFTER UPDATE OF title,variant ON orders
 WHEN (new.title<>old.title AND new.title GLOB '*[А-Яа-яЁё]*') OR
      (new.variant<>old.variant AND new.variant GLOB '*[А-Яа-яЁё]*') BEGIN
 UPDATE order_localization SET title_ru=title_ru OR new.title GLOB '*[А-Яа-яЁё]*',
   variant_ru=variant_ru OR new.variant GLOB '*[А-Яа-яЁё]*' WHERE order_id=new.id;
END;
CREATE VIEW IF NOT EXISTS pdd_sync AS
 SELECT o.id,substr(o.ordered_at,1,10) AS day,coalesce(d.stage,'') AS stage,
        coalesce(d.goods_id,'') AS goods_id,coalesce(d.sku_id,'') AS sku_id,
        (o.cny IS NOT NULL AND coalesce(s.status,'') NOT IN ('arrived','delivered','returned','lost','cancelled')
         AND coalesce(l.status,'')<>'delivered' AND a.id IS NULL
         AND coalesce(d.stage,'') NOT IN ('signed','completed')) AS refresh
 FROM orders o LEFT JOIN pdd_details d ON d.order_id=o.id
 LEFT JOIN parcel_keys k ON k.order_id=o.id LEFT JOIN parcel_statuses s ON s.tracking=k.parcel
 LEFT JOIN parcel_arrivals a ON a.tracking=k.parcel
 LEFT JOIN load_items i ON i.order_id=o.id LEFT JOIN loads l ON l.id=i.load_id;

-- Commercial identity stays stable when an item is shipped in several boxes.
-- orders is the existing cost/weight ledger. Each allocation points to one
-- ledger row and therefore participates in the same scan, load and debt logic.
CREATE TABLE IF NOT EXISTS market_lines(
 id TEXT PRIMARY KEY,
 market TEXT NOT NULL CHECK(market IN ('1688','taobao')),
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
-- The first part already has the current title, variant and recipient. Copy
-- localization flags exactly, including manual edits to only one field.
CREATE TRIGGER IF NOT EXISTS inherit_market_line AFTER INSERT ON market_allocations
 WHEN new.part>1 BEGIN
 UPDATE orders SET (who,title,variant)=(SELECT who,title,variant FROM orders WHERE id=new.line)
 WHERE id=new.order_id;
 UPDATE order_localization SET (title_ru,variant_ru)=
  (SELECT title_ru,variant_ru FROM order_localization WHERE order_id=new.line)
 WHERE order_id=new.order_id;
END;
CREATE VIEW IF NOT EXISTS market_parcels AS
 SELECT l.market,l.account,l.external_id,l.line_id,a.line,a.part,p.parcel,o.id AS order_id,o.qty,o.cny
 FROM market_allocations a JOIN market_lines l ON l.id=a.line
 JOIN orders o ON o.id=a.order_id JOIN parcel_keys p ON p.order_id=o.id;
