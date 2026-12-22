WITH data AS (
 SELECT CAST(key AS INTEGER) AS seq,value->>'date' AS day,value->>'posted' AS posted,
        value->>'cny' AS cny,value->>'byn' AS byn,value->>'fee' AS fee,
        value->>'retail' AS retail,value->>'pdd' AS pdd FROM json_each(?1)
)
INSERT INTO bank_cny(day,posted,cny,byn,fee,retail,pdd,copy)
 SELECT day,posted,cny,byn,fee,retail,pdd,
        row_number() OVER (PARTITION BY day,posted,cny,byn,fee,retail,pdd ORDER BY seq)
 FROM data WHERE true ORDER BY seq
 ON CONFLICT(day,posted,cny,byn,fee,retail,pdd,copy) DO NOTHING;
