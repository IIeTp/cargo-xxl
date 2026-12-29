-- The first part already has the current title, variant and recipient. Copy
-- localization flags exactly, including manual edits to only one field.
CREATE TRIGGER IF NOT EXISTS inherit_market_line AFTER INSERT ON market_allocations
 WHEN new.part>1 AND new.order_id<>new.line
 -- Boxes created together usually have identical fields. Compare the flags
 -- as well, preserving the difference between absent and explicit zeros.
 AND NOT EXISTS (
   SELECT 1 FROM orders first JOIN orders box ON box.id=new.order_id
   LEFT JOIN order_localization f ON f.order_id=first.id
   LEFT JOIN order_localization b ON b.order_id=box.id
   WHERE first.id=new.line AND first.who=box.who AND first.title=box.title AND first.variant=box.variant
     AND f.title_ru IS b.title_ru AND f.variant_ru IS b.variant_ru
 ) BEGIN
 UPDATE orders SET (who,title,variant)=(SELECT who,title,variant FROM orders WHERE id=new.line)
 WHERE id=new.order_id;
 -- The text update can set flags on this box. The first box owns both
 -- flags, even when it has no localization entry at all.
 DELETE FROM order_localization WHERE order_id=new.order_id;
 INSERT INTO order_localization(order_id,title_ru,variant_ru)
 SELECT new.order_id,title_ru,variant_ru FROM order_localization WHERE order_id=new.line;
END;
CREATE VIEW IF NOT EXISTS market_parcels AS
 SELECT l.market,l.account,l.external_id,l.line_id,a.line,a.part,p.parcel,o.id AS order_id,o.qty,o.cny
 FROM market_allocations a JOIN market_lines l ON l.id=a.line
 JOIN orders o ON o.id=a.order_id JOIN parcel_keys p ON p.order_id=o.id;
