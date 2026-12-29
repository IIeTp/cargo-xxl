-- No marketplace allocations. Read the orders once in purchase order.
SELECT json_group_object(id,
   json_object('day',day,'stage',CASE WHEN f.order_id IS NULL THEN stage ELSE 'refunded' END,
               'goodsId',goods_id,'skuId',sku_id,
               'refresh',iif(refresh AND f.order_id IS NULL,json('true'),json('false')),
               'titleRu',iif(title_ru,json('true'),json('false')),'variantRu',iif(variant_ru,json('true'),json('false'))))
FROM pdd_sync LEFT JOIN order_localization t ON t.order_id=id
LEFT JOIN pdd_refunds f ON f.order_id=id
WHERE id NOT IN (SELECT order_id FROM manual_items);
