-- Keep the purchase array in position order. Read manual details once.
-- An unavailable price excludes the saved row unless this is a manual item.
SELECT json_group_array(json_array(ordered_at,id,title,variant,original,sku,qty,cny,carrier,tracking,image_path)),
       json_group_object(id,
         CASE WHEN cost IS NULL AND grams IS NULL THEN json_object('who',who)
              WHEN cost IS NULL THEN json_object('who',who,'grams',grams)
              WHEN grams IS NULL THEN json_object('who',who,'cost',cost,'currency',currency)
              ELSE json_object('who',who,'grams',grams,'cost',cost,'currency',currency) END
       ) FILTER (WHERE cny IS NOT NULL OR id IN (SELECT order_id FROM manual_items)),
       (SELECT json_group_object(order_id,json_object(
          'batch',batch,'shop',shop,'reference',reference,'product',product)) FROM manual_items)
FROM (SELECT * FROM orders ORDER BY position);
