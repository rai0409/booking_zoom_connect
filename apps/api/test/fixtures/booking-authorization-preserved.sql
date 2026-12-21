DO $$ BEGIN
IF (SELECT count(*) FROM bookings)<>8 OR EXISTS(SELECT * FROM expected EXCEPT SELECT id,tenant_id,salesperson_id,customer_id,status,start_at_utc,end_at_utc FROM bookings)
OR (SELECT count(*) FROM holds h JOIN bookings b ON b.id=h.booking_id WHERE b.status='pending_verify')<>2
OR EXISTS(SELECT FROM bookings WHERE verify_token_jti IS NOT NULL OR public_confirm_token IS NOT NULL)
OR (SELECT count(*) FROM idempotency_keys WHERE response IS NULL AND request_hash IS NULL)<>2 THEN RAISE EXCEPTION 'migration invariant failed'; END IF;
END $$;
