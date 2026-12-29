-- Build the ordered statement as one JSON array. The common case needs
-- no optional fields. In a merge patch a null value omits the key.
WITH channels AS MATERIALIZED (SELECT * FROM bank_channels)
SELECT json_group_array(
 CASE WHEN market<>'' AND payment IS NULL AND base_cny IS NULL THEN
   json_object('id',id,'date',day,'posted',posted,unit,amount,'byn',byn,'fee',fee,
               'retail',iif(retail,json('true'),json('false')),'pdd',iif(pdd,json('true'),json('false')),
               'market',market)
 ELSE json_patch(
   json_object('id',id,'date',day,'posted',posted,unit,amount,'byn',byn,'fee',fee,
               'retail',iif(retail,json('true'),json('false')),'pdd',iif(pdd,json('true'),json('false'))),
   json_object('market',nullif(market,''),'refundOf',payment,'baseCny',base_cny))
 END)
FROM (
 SELECT id,day,posted,amount,byn,fee,retail,source=1 AS pdd,f.payment,m.base_cny,market,
        CASE unit WHEN 'USD' THEN 'usd' ELSE 'cny' END AS unit
 FROM bank_operations JOIN channels USING(source)
 LEFT JOIN automatic_bank_refunds f ON f.credit=id
 LEFT JOIN bank_markups m ON m.payment=id
 ORDER BY day,id
);
