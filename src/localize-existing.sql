-- Localized display fields are independent of future marketplace snapshots.
-- No row means neither field is protected. Keep existing flags verbatim,
-- including explicit zeros from older releases.
INSERT OR IGNORE INTO order_localization(order_id,title_ru,variant_ru)
 SELECT o.id,o.title GLOB '*[А-Яа-яЁё]*',o.variant GLOB '*[А-Яа-яЁё]*'
 FROM orders o
 WHERE (o.title GLOB '*[А-Яа-яЁё]*' OR o.variant GLOB '*[А-Яа-яЁё]*')
   AND NOT EXISTS (SELECT 1 FROM order_localization l WHERE l.order_id=o.id);
