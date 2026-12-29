-- No legacy row was reclassified for this copy.
INSERT INTO bank_operations(day,posted,amount,byn,fee,retail,source,copy)
 VALUES(?,?,?,?,?,?,?,?)
 ON CONFLICT(day,posted,amount,byn,fee,retail,source,copy) DO NOTHING;
