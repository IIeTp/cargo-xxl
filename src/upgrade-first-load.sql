-- Version 1 had a single batch. Preserve its charge and rounding groups.
INSERT INTO loads(id,name,gross,tare,charge)
 SELECT 1,'Первая партия',gross,tare,charge FROM shipment
 WHERE EXISTS(SELECT 1 FROM orders WHERE cny IS NOT NULL);
INSERT INTO load_items(order_id,load_id)
 SELECT id,1 FROM orders WHERE cny IS NOT NULL;
