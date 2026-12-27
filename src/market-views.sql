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
