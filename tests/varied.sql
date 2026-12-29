-- Shared by the native and concurrent HTTP read profiles. The caller
-- supplies the size, ID order and number of purchases with known gross.
-- Permute only the ID column, keeping
-- positions, prices, load membership, byte counts and the ID set intact.
BEGIN;
WITH RECURSIVE n(i) AS (
  SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i+1<(SELECT total FROM profile_size)
), purchases AS (
  SELECT i,row_number() OVER (ORDER BY CASE WHEN (SELECT shuffled FROM profile_size)
      THEN (i*2654435761)%4294967296 ELSE i END)-1 AS uid FROM n
)
INSERT INTO orders(id,ordered_at,cny,tracking,title,variant,original,sku,qty,carrier,image_path)
  SELECT printf('%09d',uid),date('2026-01-01',printf('+%d days',i/40)) || printf(' 11:00:%02d',i%40),
         100*((SELECT total FROM profile_size)+1)+i,'TRACK'||i,'Test','','Product','',1,'','demo.jpg'
  FROM purchases ORDER BY i;
UPDATE orders SET cost=cny/2,currency='BYN' WHERE position<(SELECT total FROM profile_size);
INSERT INTO bank_operations
  SELECT position,substr(ordered_at,1,10),substr(ordered_at,1,10),-cny,-cost,0,1,1,1
  FROM orders WHERE cost IS NOT NULL;
INSERT INTO bank_links SELECT id,position,'exact',cost FROM orders WHERE cost IS NOT NULL;
UPDATE orders SET
  title=CASE position%3 WHEN 0 THEN 'Широкая термолента 15 см' WHEN 1 THEN 'Набор ёмкостей 3 шт.'
        ELSE 'Фломастеры двусторонние синие' END || printf(' %05d',position),
  original=CASE position%3 WHEN 0 THEN '宽热敏胶带' WHEN 1 THEN '包装盒'
           ELSE '蓝色马克笔' END || printf(' %05d',(position*456791)%1000000),
  variant='Синий ' || (position%41), sku='蓝色 ' || (position%41),
  who=CASE position%4 WHEN 0 THEN 'Аня' WHEN 1 THEN 'Соня' WHEN 2 THEN 'Егор' ELSE 'Олег' END,
  image_path=printf('order/%08x/%08x/%08x/%08x.jpg',(position*9312351)%4294967296,
     (position*173731)%4294967296,(position*4482929)%4294967296,(position*3141291)%4294967296),
  carrier='ZTO',tracking=printf('YT%014d',(position*74326795617)%100000000000000);
INSERT INTO pdd_details(order_id,stage,goods_id,sku_id)
  SELECT id,CASE WHEN position%3=0 THEN 'signed' ELSE 'transit' END,
    printf('%09d',position*51),printf('%012d',position*9901239%1000000000000) FROM orders;
INSERT INTO loads(id,name) SELECT 1,'Load' FROM profile_size WHERE weighed<total-total/5;
INSERT INTO loads(id,name,gross,tare,charge)
  SELECT 2,'Weighed',100*weighed,0,13*weighed FROM profile_size WHERE weighed>0;
-- Every fifth purchase is unassigned. Count just the assigned purchases.
INSERT INTO load_items SELECT id,CASE WHEN position-position/5<=weighed THEN 2 ELSE 1 END
  FROM orders CROSS JOIN profile_size WHERE position%5<>0;
DROP TABLE temp.profile_size;
COMMIT;
