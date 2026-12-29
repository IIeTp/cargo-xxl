-- A line has at most 100 parts. Number its surviving parcels in their
-- original order before fetching the commercial metadata for each one.
WITH shipments AS (
 SELECT a.line,json_group_array(a.order_id ORDER BY a.part) AS parcels,count(*) AS total
 FROM market_allocations a CROSS JOIN parcel_keys USING(order_id)
 GROUP BY a.line
), parts AS (
 SELECT value AS order_id,line,key+1 AS part,total FROM shipments CROSS JOIN json_each(parcels)
 UNION ALL
 SELECT id,NULL,NULL,NULL FROM orders
 WHERE cny IS NULL OR id NOT IN (SELECT order_id FROM market_allocations)
), items AS (
 SELECT id,day,CASE WHEN f.order_id IS NULL THEN stage ELSE 'refunded' END AS status,
        goods_id,sku_id,refresh AND f.order_id IS NULL AS active,title_ru,variant_ru
 FROM pdd_sync LEFT JOIN order_localization t ON t.order_id=id
 LEFT JOIN pdd_refunds f ON f.order_id=id
 WHERE id NOT IN (SELECT order_id FROM manual_items)
)
SELECT json_group_object(i.id,
 CASE WHEN p.line IS NULL THEN
   json_object('day',day,'stage',status,'goodsId',goods_id,'skuId',sku_id,
               'refresh',iif(active,json('true'),json('false')),
               'titleRu',iif(title_ru,json('true'),json('false')),'variantRu',iif(variant_ru,json('true'),json('false')))
 ELSE
   json_object('day',day,'stage',status,'goodsId',goods_id,'skuId',sku_id,
               'refresh',iif(active,json('true'),json('false')),
               'titleRu',iif(title_ru,json('true'),json('false')),'variantRu',iif(variant_ru,json('true'),json('false')),
               'market',market,'account',account,'orderId',external_id,'lineId',line_id,
               'line',line,'part',part,'parts',total)
 END)
FROM parts p CROSS JOIN items i ON i.id=p.order_id
LEFT JOIN market_lines l ON l.id=p.line;
