-- A statement can repeat an earlier file or cover only part of its period.
-- Keep multiplicity within a channel, never by amount alone.
WITH data AS (
 SELECT CAST(key AS INTEGER) AS seq,value->>'date' AS day,value->>'posted' AS posted,
        coalesce(value->>'usd',value->>'cny') AS amount,value->>'byn' AS byn,
        value->>'fee' AS fee,value->>'retail' AS retail,
        CASE WHEN value->>'pdd' THEN 1 WHEN value->>'market'='taobao' THEN 2
             WHEN value->>'market'='1688' THEN CASE WHEN value->>'usd' IS NULL THEN 3 ELSE 4 END
             ELSE 5 END AS source
 FROM json_each(?1)
), numbered AS (
 SELECT *,row_number() OVER (PARTITION BY day,posted,amount,byn,fee,retail,source ORDER BY seq) AS copy FROM data
), missing AS MATERIALIZED (
 SELECT n.*,row_number() OVER (
   PARTITION BY day,posted,amount,byn,fee,retail,source IN (1,4) ORDER BY seq
 ) AS slot FROM numbered n WHERE NOT EXISTS(
   SELECT 1 FROM bank_operations b WHERE (b.day,b.posted,b.amount,b.byn,b.fee,b.retail,b.source,b.copy)
     =(n.day,n.posted,n.amount,n.byn,n.fee,n.retail,n.source,n.copy))
), legacy AS MATERIALIZED (
 -- Only unclassified non-PDD CNY entries can acquire a merchant on replay.
 -- Reuse their ids in place, preserving any manually assigned shares.
 SELECT *,row_number() OVER (PARTITION BY day,posted,amount,byn,fee,retail ORDER BY copy) AS slot
 FROM bank_operations WHERE source=0
)
INSERT INTO bank_operations(id,day,posted,amount,byn,fee,retail,source,copy)
 SELECT old.id,n.day,n.posted,n.amount,n.byn,n.fee,n.retail,n.source,n.copy
 FROM missing n LEFT JOIN legacy old ON n.source NOT IN (1,4)
  AND (old.day,old.posted,old.amount,old.byn,old.fee,old.retail,old.slot)
     =(n.day,n.posted,n.amount,n.byn,n.fee,n.retail,n.slot)
 WHERE true ORDER BY n.seq
 ON CONFLICT(id) DO UPDATE SET source=excluded.source,copy=excluded.copy WHERE bank_operations.source=0
 RETURNING id;
