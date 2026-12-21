BEGIN;
LOCK TABLE "bookings", "customers", "salespersons" IN SHARE ROW EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM bookings b
    JOIN customers c ON c.id = b.customer_id
    JOIN salespersons s ON s.id = b.salesperson_id
    WHERE c.tenant_id <> b.tenant_id OR s.tenant_id <> b.tenant_id
  ) THEN
    RAISE EXCEPTION 'Booking tenant mismatch. Reconcile ownership before migration.';
  END IF;
END $$;
ALTER TABLE "customers" ADD CONSTRAINT "customers_tenant_id_id_key" UNIQUE ("tenant_id", "id");
ALTER TABLE "salespersons" ADD CONSTRAINT "salespersons_tenant_id_id_key" UNIQUE ("tenant_id", "id");
ALTER TABLE "bookings"
  ADD COLUMN "hold_request_hash" TEXT,
  ADD COLUMN "email_verified_at" TIMESTAMPTZ(6),
  ADD CONSTRAINT "bookings_tenant_id_customer_id_fkey" FOREIGN KEY ("tenant_id","customer_id")
    REFERENCES "customers"("tenant_id","id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "bookings_tenant_id_salesperson_id_fkey" FOREIGN KEY ("tenant_id","salesperson_id")
    REFERENCES "salespersons"("tenant_id","id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "bookings" DROP CONSTRAINT "bookings_customer_id_fkey", DROP CONSTRAINT "bookings_salesperson_id_fkey";
ALTER TABLE "idempotency_keys" ADD COLUMN "booking_id" UUID,
  ADD COLUMN "request_hash" TEXT, ADD COLUMN "response" JSONB;
-- Historic booking IDs may have been reassigned. Reissue capabilities against the current row.
UPDATE "bookings" SET "verify_token_jti" = NULL, "public_confirm_token" = NULL
WHERE "verify_token_jti" IS NOT NULL OR "public_confirm_token" IS NOT NULL;
COMMIT;
