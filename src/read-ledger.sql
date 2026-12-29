-- Send the channel names and currencies once, retaining the same source
-- restrictions and chronological order as the object response in ledger.sql.
-- As with purchases, only complete JSON rows are joined here. The state
-- encoder surrounds the list with brackets in the final response.
SELECT coalesce(group_concat(operation),''),
       (SELECT json_group_object(source,json_array(market,unit)) FROM bank_channels)
FROM (
 SELECT json_array(id,day,posted,source,amount,byn,fee,retail,f.payment,m.base_cny) AS operation
 FROM bank_operations
 LEFT JOIN automatic_bank_refunds f ON f.credit=id
 LEFT JOIN bank_markups m ON m.payment=id
 WHERE source IN (SELECT source FROM bank_channels)
 ORDER BY day,id
);
