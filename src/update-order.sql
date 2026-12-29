-- check-order.sql has selected a full edit of this position.
-- Never overwrite the recipient, weight, cost, bank links or local text.
UPDATE orders SET
 ordered_at=?1,
 title=CASE WHEN title=original AND NOT EXISTS(
   SELECT 1 FROM order_localization WHERE order_id=?2 AND title_ru) THEN ?4 ELSE title END,
 variant=CASE WHEN variant=sku AND ?5<>'' AND NOT EXISTS(
   SELECT 1 FROM order_localization WHERE order_id=?2 AND variant_ru) THEN ?5 ELSE variant END,
 original=?4,
 sku=coalesce(nullif(?5,''),sku),
 carrier=coalesce(nullif(?6,''),carrier),
 tracking=coalesce(nullif(?7,''),tracking),
 image_path=coalesce(nullif(?8,''),image_path),qty=?10,cny=?11
WHERE position=?9;
