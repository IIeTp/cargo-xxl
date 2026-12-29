-- Merge the two ordered ID indexes. LIMIT -1 keeps the ORDER BY in the
-- subquery so SQLite need not build a temporary B-tree for EXCEPT.
INSERT OR IGNORE INTO order_localization(order_id,title_ru,variant_ru)
 SELECT o.id,o.title GLOB '*[А-Яа-яЁё]*',o.variant GLOB '*[А-Яа-яЁё]*'
 FROM (SELECT id FROM orders EXCEPT SELECT order_id FROM order_localization ORDER BY 1 LIMIT -1) m
 CROSS JOIN orders o ON o.id=m.id
 WHERE o.title GLOB '*[А-Яа-яЁё]*' OR o.variant GLOB '*[А-Яа-яЁё]*';
