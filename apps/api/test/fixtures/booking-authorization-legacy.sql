-- Synthetic T03 rows, including an ID assigned to two successive customers.
INSERT INTO tenants(id,name,slug) VALUES (gen_random_uuid(),'first','first'),(gen_random_uuid(),'second','second');
INSERT INTO customers(id,tenant_id,email) SELECT gen_random_uuid(),id,slug||'@example.invalid' FROM tenants;
INSERT INTO salespersons(id,tenant_id,graph_user_id,display_name,timezone) SELECT gen_random_uuid(),id,'test','test','UTC' FROM tenants;
INSERT INTO bookings(id,updated_at,tenant_id,customer_id,salesperson_id,status,idempotency_key,start_at_utc,end_at_utc,verify_token_jti,public_confirm_token)
SELECT gen_random_uuid(),now(),t.id,c.id,s.id, st::"BookingStatus",st,now()+i*interval '1 day', now()+i*interval '1 day'+interval '30 min','fixture','fixture'
FROM tenants t JOIN customers c ON c.tenant_id=t.id JOIN salespersons s ON s.tenant_id=t.id CROSS JOIN unnest(ARRAY['confirmed','pending_verify','expired','canceled']) WITH ORDINALITY AS a(st,i);
INSERT INTO holds SELECT id, now()+interval '10 min' FROM bookings WHERE status='pending_verify';
INSERT INTO idempotency_keys(id,tenant_id,scope,key) SELECT gen_random_uuid(),id,'confirm','old' FROM tenants;
INSERT INTO customers(id,tenant_id,email) SELECT gen_random_uuid(),id,'former@example.invalid' FROM tenants WHERE slug='first';
UPDATE bookings SET customer_id=(SELECT id FROM customers WHERE email='former@example.invalid') WHERE status='confirmed' AND tenant_id=(SELECT id FROM tenants WHERE slug='first');
UPDATE bookings SET customer_id=(SELECT id FROM customers WHERE email='first@example.invalid') WHERE status='confirmed' AND tenant_id=(SELECT id FROM tenants WHERE slug='first');
CREATE TABLE expected AS SELECT id,tenant_id,salesperson_id,customer_id,status,start_at_utc,end_at_utc FROM bookings;
UPDATE bookings SET customer_id=(SELECT id FROM customers WHERE email='second@example.invalid') WHERE status='expired' AND tenant_id=(SELECT id FROM tenants WHERE slug='first');
