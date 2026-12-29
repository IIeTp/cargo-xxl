-- Quote every key and value in SQLite. Concatenating the already encoded
-- arrays avoids parsing and encoding them again for the outer object.
SELECT '{'||coalesce(group_concat(json_quote(order_id)||':['||parts||']'),'')||'}'
FROM (
 SELECT order_id,group_concat(json_object(
   'credit',credit,'share',share,'full',iif(full_refund,json('true'),json('false'))
 ) ORDER BY credit) AS parts
 FROM bank_credit_links
 GROUP BY order_id
);
