-- Send each commercial line once. The (line,part) index puts surviving
-- boxes in order. A null box ID refers to the line's own ID.
SELECT json_array(m.id,m.market,m.account,m.external_id,m.line_id),(
  SELECT json_group_array(nullif(order_id,m.id)) FROM (
    -- The FK guarantees the order exists. Check just the exceptions to
    -- parcel_keys membership instead of reopening every purchase by ID.
    SELECT a.order_id FROM market_allocations a
    WHERE a.line=m.id AND (
       NOT EXISTS(SELECT 1 FROM orders INDEXED BY orders_without_cny
                  WHERE id=a.order_id AND cny IS NULL)
       OR a.order_id IN (SELECT order_id FROM manual_items))
    ORDER BY a.part
  )
)
FROM market_lines m;
