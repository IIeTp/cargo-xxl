-- Input positions match the original order fields. The writer holds an
-- IMMEDIATE transaction, so the position stays valid through the update.
-- Match OrderEdit in store.c. Mixed changes take the full update path.
SELECT position,
       CASE WHEN ordered_at<>?1 OR original<>?4 OR (?8<>'' AND image_path<>?8)
                  OR (?5<>'' AND sku<>?5) THEN 3
            WHEN (?6<>'' AND carrier<>?6) OR (?7<>'' AND tracking<>?7)
                 THEN CASE WHEN qty<>?10 OR cny<>?11 THEN 3 ELSE 1 END
            WHEN qty<>?10 OR cny<>?11 THEN 2
            ELSE 0 END,
       d.stage,d.goods_id,d.sku_id
FROM orders LEFT JOIN pdd_details d ON d.order_id=orders.id
WHERE id=?2 AND cny IS NOT NULL;
