import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	cpSync,
	mkdtempSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { prisma } from "../src/prisma";

const migration = "20261212190000_booking_authorization";

test("T03 upgrade stops on mixed ownership and preserves reconciled history and legacy receipts", async () => {
	const db = "booking_test_" + randomUUID().replace(/-/g, "");
	const url = new URL(process.env.DATABASE_URL!);
	url.pathname = "/" + db;
	const dir = mkdtempSync(path.join(tmpdir(), "booking-migration-"));
	const source = path.join(__dirname, "../prisma");
	const schema = path.join(dir, "schema.prisma");
	function command(args: string[], input?: string, expected = 0) {
		const result = spawnSync(
			process.execPath,
			[require.resolve("prisma/build/index.js"), ...args, "--schema", schema],
			{
				env: { ...process.env, DATABASE_URL: url.toString() },
				input,
				encoding: "utf8",
				timeout: 30000,
			},
		);
		// Keep fixture credentials and Prisma connection details out of test reports.
		expect(result.status).toBe(expected);
	}
	const sql = (input: string) => command(["db", "execute", "--stdin"], input);
	const fixture = (name: string) =>
		readFileSync(path.join(__dirname, "fixtures", name), "utf8");
	try {
		await prisma.$executeRawUnsafe('CREATE DATABASE "' + db + '"');
		cpSync(path.join(source, "schema.prisma"), schema);
		mkdirSync(path.join(dir, "migrations"));
		for (const file of readdirSync(path.join(source, "migrations")).filter(
			(name) => name < migration || name === "migration_lock.toml",
		)) {
			cpSync(
				path.join(source, "migrations", file),
				path.join(dir, "migrations", file),
				{ recursive: true },
			);
		}
		command(["migrate", "deploy"]);
		sql(fixture("booking-authorization-legacy.sql"));
		cpSync(
			path.join(source, "migrations", migration),
			path.join(dir, "migrations", migration),
			{ recursive: true },
		);
		command(["migrate", "deploy"], undefined, 1);
		sql(`DO $$ BEGIN
      IF EXISTS (SELECT FROM information_schema.columns WHERE table_name='bookings' AND column_name='email_verified_at')
      OR NOT EXISTS (SELECT FROM bookings b JOIN customers c ON c.id=b.customer_id WHERE b.tenant_id<>c.tenant_id)
      THEN RAISE EXCEPTION 'failed migration changed fixture'; END IF;
    END $$;`);
		sql(
			"UPDATE bookings b SET customer_id=e.customer_id FROM expected e WHERE e.id=b.id AND b.customer_id<>e.customer_id",
		);
		command(["migrate", "resolve", "--rolled-back", migration]);
		command(["migrate", "deploy"]);
		sql(fixture("booking-authorization-preserved.sql"));
		sql(`INSERT INTO graph_subscriptions(id,tenant_id,salesperson_id,subscription_id,resource,expiration_utc,updated_at_utc,client_state)
      SELECT gen_random_uuid(),t.id,s.id,gen_random_uuid()::text,'legacy',now()+interval '1 day',now(),
       CASE WHEN t.id=s.tenant_id THEN NULL ELSE gen_random_uuid()::text END
      FROM tenants t CROSS JOIN salespersons s WHERE t.slug='first';
      INSERT INTO webhook_jobs(id,tenant_id,salesperson_id,subscription_id,change_type,resource_id,received_at_utc,updated_at_utc,raw_notification)
      SELECT gen_random_uuid(),tenant_id,salesperson_id,subscription_id,'updated','fixture',now(),now(),'{}' FROM graph_subscriptions;
      INSERT INTO audit_logs(id,tenant_id,actor_type,actor_id,action,target_type,target_id,created_at_utc)
      SELECT gen_random_uuid(),id,'system','fixture','fixture','tenant',id::text,now() FROM tenants;`);
		sql(readFileSync(path.join(source, "check-graph-legacy.sql"), "utf8"));
		const boundary = "20261213160000_graph_boundary";
		cpSync(
			path.join(source, "migrations", boundary),
			path.join(dir, "migrations", boundary),
			{ recursive: true },
		);
		command(["migrate", "deploy"]);
		sql(fixture("booking-authorization-preserved.sql"));
		sql(`DO $$ BEGIN
      IF (SELECT count(*) FROM tenants)<>2 OR (SELECT count(*) FROM salespersons)<>2
      OR (SELECT count(*) FROM audit_logs WHERE action='fixture')<>2
      OR (SELECT count(*) FROM graph_subscriptions WHERE state='quarantined')<>2
      OR (SELECT count(*) FROM graph_subscriptions WHERE legacy_client_state IS NOT NULL)<>1
      OR (SELECT count(*) FROM webhook_jobs WHERE binding_id IS NULL AND legacy_notification IS NOT NULL)<>2
      THEN RAISE EXCEPTION 'Graph quarantine invariant failed'; END IF;
    END $$;`);
		const access="20261213180000_customer_access";
		const migrationSql=readFileSync(path.join(source,"migrations",access,"migration.sql"),"utf8");
		command(["db","execute","--stdin"],migrationSql.replace("COMMIT;","SELECT 1/0; COMMIT;"),1);
		sql(`DO $$ BEGIN IF to_regclass('customer_users') IS NOT NULL THEN RAISE EXCEPTION 'rollback'; END IF; END $$;`);
		cpSync(path.join(source,"migrations",access),path.join(dir,"migrations",access),{recursive:true});
		command(["migrate","deploy"]);
		sql(fixture("booking-authorization-preserved.sql"));
		sql(`DO $$ BEGIN IF (SELECT count(*) FROM tenants)<>2 OR (SELECT count(*) FROM salespersons)<>2
        OR (SELECT count(*) FROM graph_subscriptions WHERE state='quarantined')<>2
        OR EXISTS(SELECT FROM memberships) OR EXISTS(SELECT FROM customer_users)
        THEN RAISE EXCEPTION 'access isolation'; END IF; END $$;`);
	} finally {
		await prisma.$executeRawUnsafe('DROP DATABASE IF EXISTS "' + db + '"');
		await prisma.$disconnect();
		rmSync(dir, { recursive: true, force: true });
	}
}, 90000);
