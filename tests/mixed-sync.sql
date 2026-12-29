-- Identical extension plans in the native and multiplexed HTTP profiles.
-- Signed first box, active second box, missing first box and refunds.
BEGIN;
WITH RECURSIVE n(i) AS (
 SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i+1<(SELECT total FROM profile_size)
)
INSERT INTO orders(id,ordered_at,cny,tracking,title,variant,original,sku,qty,carrier,image_path)
SELECT CASE i%10 WHEN 0 THEN printf('tb-%032x',i/10) WHEN 1 THEN printf('a8-%032x',i/10)
       WHEN 2 THEN printf('tb-%032x-2',i/10) WHEN 3 THEN printf('dw-%032x-2',i/10)
       ELSE 'item-'||i END,date('2025-01-01','+'||(i/10%365)||' days')||' 13:15:12',
       3990,'TRACK'||i,'Товар '||i,'Orange','商品','',1,'ZTO','demo.png' FROM n;
INSERT INTO pdd_details(order_id,stage)
SELECT id,CASE WHEN (position-1)%10 IN (0,1,6,9) THEN 'signed' ELSE 'transit' END FROM orders;
INSERT INTO pdd_refunds SELECT id FROM orders WHERE (position-1)%10 IN (4,7);
COMMIT;
