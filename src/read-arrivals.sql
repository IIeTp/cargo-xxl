-- Receipt and manual status are independent. Either table can be empty.
SELECT (SELECT json_group_object(tracking,json_object('id',id,'stamp',stamp)) FROM parcel_arrivals),
       (SELECT json_group_object(tracking,status) FROM parcel_statuses);
