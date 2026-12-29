-- Standalone SQL reference for testing and profiling the native importer.
-- A statement can repeat an earlier file or cover only part of its period.
-- Keep multiplicity within a channel, never by amount alone.
-- Each read of json_each.value renders the entire object. Read it once
-- before decoding the fields for both the ranking and output.
WITH raw AS MATERIALIZED (
 SELECT key,value FROM json_each(?1)
), data AS MATERIALIZED (
 SELECT CAST(key AS INTEGER) AS seq,value->>'date' AS day,value->>'posted' AS posted,
        coalesce(value->>'usd',value->>'cny') AS amount,value->>'byn' AS byn,
        value->>'fee' AS fee,value->>'retail' AS retail,
        CASE WHEN value->>'pdd' THEN 1 WHEN value->>'market'='taobao' THEN 2
             WHEN value->>'market'='1688' THEN CASE WHEN value->>'usd' IS NULL THEN 3 ELSE 4 END
             WHEN value->>'market'='dewu' THEN 6 ELSE 7 END AS source
 FROM raw
), numbered AS (
 SELECT *,row_number() OVER (PARTITION BY day,posted,amount,byn,fee,retail,source ORDER BY seq) AS copy FROM data
), fresh AS MATERIALIZED (
 SELECT * FROM numbered n WHERE NOT EXISTS(
   SELECT 1 FROM bank_operations b WHERE (b.day,b.posted,b.amount,b.byn,b.fee,b.retail,b.source,b.copy)
     =(n.day,n.posted,n.amount,n.byn,n.fee,n.retail,n.source,n.copy))
), legacy AS MATERIALIZED (
 -- Reproduce the old parser's copy numbers for identical transactions.
 -- Channel 5 pooled Dewu with unknown merchants, but excluded Taobao and 1688.
 SELECT *,row_number() OVER (PARTITION BY day,posted,amount,byn,fee,retail,source ORDER BY copy) AS slot
 FROM bank_operations WHERE source IN (0,5)
 -- Day is part of every slot and every matching key. Keep all copies
 -- on the dates that can actually reclassify an older transaction.
 AND day IN (SELECT day FROM fresh WHERE source NOT IN (1,4))
), missing AS MATERIALIZED (
 -- Only charge types that can have legacy matches need both rankings.
 SELECT n.*,row_number() OVER (
   PARTITION BY day,posted,amount,byn,fee,retail,source IN (6,7) ORDER BY seq
 ) AS slot FROM fresh n WHERE source NOT IN (1,4) AND EXISTS(SELECT 1 FROM legacy)
), replay AS MATERIALIZED (
 SELECT n.*,old.id AS prior,row_number() OVER (
   PARTITION BY n.day,n.posted,n.amount,n.byn,n.fee,n.retail,old.id IS NULL ORDER BY n.seq
 ) AS fallback
 FROM missing n LEFT JOIN legacy old ON old.source=5 AND n.source IN (6,7)
  AND (old.day,old.posted,old.amount,old.byn,old.fee,old.retail,old.slot)
     =(n.day,n.posted,n.amount,n.byn,n.fee,n.retail,n.slot)
), resolved AS (
 -- Only remaining non-PDD CNY rows can reuse the oldest channel (0).
 SELECT n.seq,coalesce(n.prior,old.id) AS payment,n.day,n.posted,n.amount,n.byn,n.fee,n.retail,n.source,n.copy
 FROM replay n LEFT JOIN legacy old ON old.source=0 AND n.prior IS NULL
  AND (old.day,old.posted,old.amount,old.byn,old.fee,old.retail,old.slot)
     =(n.day,n.posted,n.amount,n.byn,n.fee,n.retail,n.fallback)
 UNION ALL
 SELECT seq,NULL,day,posted,amount,byn,fee,retail,source,copy
 FROM fresh WHERE source IN (1,4) OR NOT EXISTS(SELECT 1 FROM legacy)
)
-- Retain payment ids and all existing allocations in statement order.
INSERT INTO bank_operations(id,day,posted,amount,byn,fee,retail,source,copy)
 SELECT payment,day,posted,amount,byn,fee,retail,source,copy
 FROM resolved WHERE true ORDER BY seq
 ON CONFLICT(id) DO UPDATE SET source=excluded.source,copy=excluded.copy WHERE bank_operations.source IN (0,5)
 RETURNING id;
