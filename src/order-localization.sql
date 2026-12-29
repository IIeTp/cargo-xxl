-- Optional translation flags for an order. Keep the two bits alongside
-- the primary key so an import only needs to update one B-tree.
CREATE TABLE IF NOT EXISTS order_localization(
 order_id TEXT PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
 title_ru INTEGER NOT NULL CHECK(title_ru IN(0,1)),
 variant_ru INTEGER NOT NULL CHECK(variant_ru IN(0,1))
) STRICT, WITHOUT ROWID;
