-- Bind the same fields as INSERT. A custom title or translated variant belongs
-- to Cargo XXL. Never touch the recipient, weight, cost or bank links here.
UPDATE orders SET
 ordered_at=?1,
 title=CASE WHEN NOT l.title_ru AND title=original THEN ?4 ELSE title END,
 original=?4,
 variant=CASE WHEN NOT l.variant_ru AND variant=sku AND ?5<>'' THEN ?5 ELSE variant END,
 sku=coalesce(nullif(?5,''),sku),
 carrier=coalesce(nullif(?6,''),carrier),
 tracking=coalesce(nullif(?7,''),tracking),
 image_path=coalesce(nullif(?8,''),image_path),qty=?10,cny=?11
FROM order_localization l
WHERE id=?2 AND l.order_id=orders.id AND cny IS NOT NULL AND (
 ?12 OR ordered_at<>?1 OR original<>?4 OR (?8<>'' AND image_path<>?8) OR qty<>?10 OR cny<>?11
 OR (?5<>'' AND sku<>?5) OR (?6<>'' AND carrier<>?6) OR (?7<>'' AND tracking<>?7)
);
