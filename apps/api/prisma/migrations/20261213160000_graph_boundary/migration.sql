BEGIN;
LOCK TABLE tenants,salespersons,graph_subscriptions,webhook_jobs IN ACCESS EXCLUSIVE MODE;
ALTER TABLE tenants ADD COLUMN graph_epoch integer NOT NULL DEFAULT 0;
ALTER TABLE salespersons ADD COLUMN graph_epoch integer NOT NULL DEFAULT 0,
 ADD COLUMN graph_paused boolean NOT NULL DEFAULT false,
 ADD COLUMN provision_failures integer NOT NULL DEFAULT 0,
 ADD COLUMN provision_after timestamptz, ADD COLUMN provision_error text;
ALTER TABLE graph_subscriptions DROP CONSTRAINT graph_subscriptions_tenant_id_salesperson_id_key;
ALTER TABLE graph_subscriptions RENAME COLUMN client_state TO legacy_client_state;
ALTER TABLE graph_subscriptions ADD COLUMN state text NOT NULL DEFAULT 'quarantined',
 ADD COLUMN directory text, ADD COLUMN mailbox text, ADD COLUMN application text,
 ADD COLUMN tenant_epoch int, ADD COLUMN staff_epoch int, ADD COLUMN secret_hash text,
 ADD COLUMN retry_at timestamptz, ADD COLUMN failures integer NOT NULL DEFAULT 0,
 ADD CONSTRAINT graph_binding_unique UNIQUE(id,tenant_id,salesperson_id,subscription_id),
 ADD CONSTRAINT graph_active CHECK(state IN ('active','retired','quarantined') AND
 (state <> 'active' OR (directory IS NOT NULL AND mailbox IS NOT NULL AND application IS NOT NULL
 AND staff_epoch IS NOT NULL AND tenant_epoch IS NOT NULL AND legacy_client_state IS NULL
 AND secret_hash IS NOT NULL AND secret_hash ~ '^[a-f0-9]{64}$')));
CREATE UNIQUE INDEX graph_active_person ON graph_subscriptions(tenant_id,salesperson_id) WHERE state='active';
ALTER TABLE webhook_jobs RENAME COLUMN raw_notification TO legacy_notification;
ALTER TABLE webhook_jobs ADD COLUMN binding_id uuid,
 ADD COLUMN result_hash text, ADD COLUMN completion_order bigint,
 ADD CONSTRAINT webhook_binding_fk FOREIGN KEY(binding_id,tenant_id,salesperson_id,subscription_id)
 REFERENCES graph_subscriptions(id,tenant_id,salesperson_id,subscription_id) ON UPDATE RESTRICT,
 ADD CONSTRAINT webhook_minimal CHECK(binding_id IS NULL OR
 (legacy_notification IS NULL AND payload='{}'::jsonb AND notification_id IS NULL));
CREATE SEQUENCE graph_completion_order;
CREATE UNIQUE INDEX graph_one_processing ON webhook_jobs(binding_id,resource_id)
 WHERE status='processing' AND binding_id IS NOT NULL;
CREATE INDEX graph_job_history ON webhook_jobs(binding_id,resource_id,completion_order);
CREATE FUNCTION graph_epoch_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 NEW.graph_epoch := OLD.graph_epoch+1;
 RETURN NEW;
END $$;
CREATE TRIGGER graph_tenant_epoch BEFORE UPDATE OF m365_tenant_id,status ON tenants FOR EACH ROW
 WHEN (OLD.m365_tenant_id IS DISTINCT FROM NEW.m365_tenant_id OR OLD.status<>NEW.status)
 EXECUTE FUNCTION graph_epoch_change();
CREATE TRIGGER graph_staff_epoch BEFORE UPDATE OF tenant_id,active,graph_user_id,graph_paused ON salespersons FOR EACH ROW
 WHEN (OLD.graph_paused<>NEW.graph_paused OR OLD.tenant_id<>NEW.tenant_id OR OLD.active<>NEW.active OR OLD.graph_user_id<>NEW.graph_user_id)
 EXECUTE FUNCTION graph_epoch_change();
COMMIT;
