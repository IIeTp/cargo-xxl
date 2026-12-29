-- Keep other shares, the original bank operation and other parcels intact.
DELETE FROM bank_links WHERE order_id IN (SELECT id FROM removing);
DELETE FROM bank_markups WHERE payment IN (SELECT payment FROM removing)
 AND NOT EXISTS(SELECT 1 FROM bank_links WHERE payment=bank_markups.payment);
INSERT INTO market_omissions(line,part,qty)
 SELECT a.line,a.part,o.qty FROM market_allocations a JOIN orders o ON o.id=a.order_id
 WHERE a.order_id IN (SELECT id FROM removing);
DELETE FROM orders WHERE id IN (SELECT id FROM removing);
DELETE FROM market_lines WHERE id IN (SELECT line FROM removing)
 AND NOT EXISTS(SELECT 1 FROM market_allocations WHERE line=market_lines.id);
DELETE FROM parcel_arrivals WHERE tracking IN (SELECT orphan FROM removing);
DELETE FROM parcel_statuses WHERE tracking IN (SELECT orphan FROM removing);
DROP TABLE temp.removing;
