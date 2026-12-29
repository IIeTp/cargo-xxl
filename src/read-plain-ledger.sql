-- Without marketplace refund evidence bank_refunds cannot produce a
-- credit. Manual credit allocations still travel in creditLinks.
SELECT coalesce(group_concat(operation),''),
       (SELECT json_group_object(source,json_array(market,unit)) FROM bank_channels)
FROM (
 SELECT json_array(id,day,posted,source,amount,byn,fee,retail,NULL,NULL) AS operation
 FROM bank_operations
 WHERE source IN (SELECT source FROM bank_channels)
 ORDER BY day,id
);
