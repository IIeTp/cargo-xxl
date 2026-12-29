-- Visit the PDF in order. Each successful update removes the oldest
-- available copy from the legacy index, even if copy numbers have gaps.
-- Channel 5 pooled Dewu with unknown merchants. Channel 0 is the fallback
-- for all non-PDD CNY charges. Never consume a slot for a known copy.
UPDATE bank_operations SET source=?7,copy=?8
WHERE id=coalesce(
 (SELECT id FROM bank_operations WHERE ?7 IN (6,7)
    AND (day,posted,amount,byn,fee,retail,source)=(?1,?2,?3,?4,?5,?6,5)
  ORDER BY copy LIMIT 1),
 (SELECT id FROM bank_operations WHERE ?7 NOT IN (1,4)
    AND (day,posted,amount,byn,fee,retail,source)=(?1,?2,?3,?4,?5,?6,0)
  ORDER BY copy LIMIT 1)
)
-- The cast keeps SQLite from reconsidering the source=1 partial index
-- and recompiling this statement every time the channel is bound.
AND NOT EXISTS(SELECT 1 FROM bank_operations WHERE
    (day,posted,amount,byn,fee,retail,source,copy)=(?1,?2,?3,?4,?5,?6,CAST(?7 AS INTEGER),?8));
