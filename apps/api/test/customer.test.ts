import { config } from "../src/config";
import { randomUUID } from "node:crypto";
import { INestApplication, Module } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { prisma as db } from "../src/prisma";
import {
	CustomerController,
	bootstrapOwner,
	requireConnectionOwner,
} from "../src/customer.controller";
import { hash, secret } from "../src/customer-auth";
import { GraphMailSender } from "../src/mail/graph-mail-sender";
import { InternalController } from "../src/internal.controller";
import { BookingService } from "../src/services/booking.service";
import type { CustomerRole } from "@prisma/client";

@Module({
	controllers: [CustomerController, InternalController],
	providers: [
		{
			provide: BookingService,
			useValue: {
				listBookingsInternal: async () => [],
				buildCustomerLinksInternal: async () => ({}),
				reinviteBookingInternal: async () => ({}),
				recordAttendance: async () => ({}),
			},
		},
	],
})
class AccessModule {}
let app: INestApplication, url: string;
const issuer = "https://issuer.invalid",
	origin = "https://web.invalid";
const mailbox: string[] = [];
const oldKey = config.adminApiKey;
beforeAll(async () => {
	config.adminApiKey = secret();
	Object.assign(process.env, {
		OIDC_ISSUER: issuer,
		APP_URL: origin,
		INVITATION_MAIL_DIRECTORY: "mock",
	});
	jest
		.spyOn(GraphMailSender.prototype, "send")
		.mockImplementation(async (m) => {
			mailbox.push(m.body.split("\n").pop()!);
		});
	app = await NestFactory.create(AccessModule, { logger: false });
	await app.listen(0, "127.0.0.1");
	url = await app.getUrl();
});
afterAll(async () => {
	config.adminApiKey = oldKey;
	jest.restoreAllMocks();
	await app.close();
	await db.$disconnect();
});
async function person(tenantId?: string, role: CustomerRole = "MEMBER") {
	const sub = randomUUID(),
		email = sub + "@example.invalid",
		token = secret(),
		digest = hash(token);
	const u = await db.user.create({ data: { issuer, sub, email } });
	if (tenantId)
		await db.membership.create({ data: { userId: u.id, tenantId, role } });
	const expires = new Date(Date.now() + 900000);
	await db.customerSession.create({
		data: { digest, userId: u.id, tenantId, expires, idle: expires },
	});
	const cookie = "booking-session=" + token;
	function send(
		data: object,
		path = "command",
		extra: Record<string, string> = {},
	) {
		return fetch(url + "/v1/customer/" + path, {
			headers: {
				cookie,
				origin,
				"content-type": "application/json",
				"x-manage": "1",
				...extra,
			},
			method: "POST",
			body: JSON.stringify(data),
		});
	}
	const act = async (op: string, b: object = {}) =>
		(
			await send({
				op,
				...(op === "accept" || op === "create" ? {} : { tenantId }),
				...b,
			})
		).status;
	return { id: u.id, sub, email, send, act, cookie, digest };
}
async function org() {
	const { id } = await db.tenant.create({
		data: { name: "Fixture", slug: randomUUID(), status: "active" },
	});
	const a = await person(id, "OWNER");
	return { id, a };
}
async function invite(a: Awaited<ReturnType<typeof person>>, email: string) {
	expect(await a.act("invite", { email, role: "MEMBER" })).toBe(201);
	const code = mailbox.pop()!;
	const row = await db.invitation.findUniqueOrThrow({
		where: { digest: hash(code) },
	});
	expect(JSON.stringify(row).includes(code)).toBe(false);
	return { code, id: row.id };
}
async function race(tenantId: string, ...jobs: (() => Promise<number>)[]) {
	let pending!: Promise<number[]>;
	await db.$transaction(async (tx) => {
		await tx.$queryRaw`SELECT id FROM tenants WHERE id=${tenantId}::uuid FOR UPDATE`;
		pending = Promise.all(jobs.map((j) => j()));
		for (let i = 0; i < 100; i++) {
			await tx.$executeRaw`SELECT pg_stat_clear_snapshot()`;
			const [r] = await tx.$queryRaw<
				{ n: number }[]
			>`SELECT count(*)::int n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND cardinality(pg_blocking_pids(pid))>0`;
			if (r.n >= 2) return;
			await new Promise((r) => setTimeout(r, 15));
		}
		throw Error("missing PG contention");
	});
	const statuses = (await pending).sort();
	console.log("T08 wait>=2", statuses.join("/"));
	return statuses;
}
test.each(["idle", "expires", "disabled", "logout"])(
	"session %s",
	async (kind) => {
		const { a } = await org();
		if (kind === "logout")
			expect((await a.send({}, "logout")).status).toBe(201);
		else if (kind === "disabled")
			await db.user.update({ where: { id: a.id }, data: { active: false } });
		else
			await db.customerSession.update({
				where: { digest: a.digest },
				data: { [kind]: new Date(0) },
			});
		expect(await a.act("dashboard")).toBe(401);
		if (kind === "disabled") {
			await db.user.update({ where: { id: a.id }, data: { active: true } });
			expect(await a.act("dashboard")).toBe(401);
		}
	},
);
test("origin, csrf and anonymous", async () => {
	const a = await person();
	const badHeaders: Record<string, string>[] = [
		{ origin: "https://foreign.invalid" },
		{ "x-manage": "" },
	];
	for (const extra of badHeaders)
		expect((await a.send({}, "command", extra)).status).toBe(403);
	expect((await fetch(url + "/v1/customer/me")).status).toBe(401);
});
test("operator APIs reject customer", async () => {
	const { a } = await org();
	for (const path of [
		"a/bookings",
		"a/bookings/x/links",
		"a/bookings/x/reinvite",
		"attendance/x",
	]) {
		const r = await fetch(url + "/v1/internal/" + path, {
			method: /reinvite|attendance/.test(path) ? "POST" : "GET",
			headers: { cookie: a.cookie },
		});
		expect(r.status).toBe(401);
	}
});
test("issuer is part of identity and bootstrap requires approval", async () => {
	const a = await person();
	const other = await db.user.create({
		data: { issuer: issuer + "/other", sub: a.sub, email: a.email },
	});
	expect(other.id !== a.id).toBe(true);
	const t = await db.tenant.create({
		data: { name: "old", slug: randomUUID(), status: "active" },
	});
	expect(await a.act("select", { tenantId: t.id })).toBe(403);
	await expect(bootstrapOwner(t.id, a.id, "")).rejects.toThrow();
	await bootstrapOwner(t.id, a.id, "QA-123");
	await expect(bootstrapOwner(t.id, a.id, "QA-123")).rejects.toThrow();
	expect(await a.act("select", { tenantId: t.id })).toBe(201);
});
test("concurrent creation and owner rollback", async () => {
	const a = await person(),
		b = await person();
	const slug = randomUUID(),
		create = { slug, name: "new" };
	expect(await a.act("create", create)).toBe(403);
	process.env.CUSTOMER_CREATORS = [a, b]
		.map((p) => hash(JSON.stringify([issuer, p.sub])))
		.join(",");
	expect(
		(
			await Promise.all([a.act("create", create), b.act("create", create)])
		).sort(),
	).toEqual([201, 409]);
	const t = await db.tenant.findUniqueOrThrow({ where: { slug } });
	expect(
		await db.membership.count({ where: { tenantId: t.id, role: "OWNER" } }),
	).toBe(1);
	const bad = randomUUID();
	await expect(
		db.tenant.create({
			data: {
				name: "rollback",
				slug: bad,
				memberships: { create: { role: "OWNER", userId: randomUUID() } },
			},
		}),
	).rejects.toThrow();
	expect(await db.tenant.count({ where: { slug: bad } })).toBe(0);
});
test.each(["OWNER", "ADMIN", "MEMBER"] as const)(
	"tenant isolation %s",
	async (role) => {
		const A = await org(),
			B = await org(),
			a = await person(A.id, role);
		const inv = await invite(B.a, a.email);
		const staff = await db.salesperson.create({
			data: {
				tenant_id: B.id,
				display_name: "private",
				graph_user_id: randomUUID(),
				timezone: "UTC",
			},
		});
		const customer = await db.customer.create({
			data: { tenant_id: B.id, email: B.a.email },
		});
		const booking = await db.booking.create({
			data: {
				tenant_id: B.id,
				customer_id: customer.id,
				salesperson_id: staff.id,
				status: "confirmed",
				start_at_utc: new Date(),
				end_at_utc: new Date(Date.now() + 3600000),
				idempotency_key: randomUUID(),
			},
		});
		for (const [op, b] of Object.entries({
			dashboard: {},
			select: {},
			invite: { email: a.email, role: "MEMBER" },
			rename: { name: "bad" },
			remove: { userId: B.a.id },
			role: { userId: B.a.id, role: "MEMBER" },
			staff: { id: staff.id },
			booking: { id: booking.id },
			revoke: { id: inv.id },
		})) {
			expect(await a.act(op, { tenantId: B.id, ...b })).toBe(403);
			if (["remove", "role", "booking", "staff", "revoke"].includes(op))
				expect(await a.act(op, b)).toBe(403);
		}
		for (const op of ["graph", "export", "operator", "__proto__"])
			expect(await a.act(op)).toBe(400);
		for (const key of ["page", "search", "organizationId", "count"])
			expect(await a.act("dashboard", { [key]: B.id })).toBe(400);
		const result = await a.send({ op: "dashboard", tenantId: A.id });
		expect(result.status).toBe(201);
		const text = await result.text();
		for (const value of [
			B.id,
			B.a.email,
			booking.id,
			staff.id,
			inv.code,
			a.cookie,
		])
			expect(text.includes(value)).toBe(false);
		expect(
			await db.auditLog.count({ where: { tenant_id: B.id, actor_id: a.id } }),
		).toBe(0);
		expect(
			(await db.tenant.findUniqueOrThrow({ where: { id: B.id } })).name,
		).toBe("Fixture");
	},
);
test.each(["MEMBER", "ADMIN"] as const)("no escalation %s", async (role) => {
	const { id } = await org(),
		a = await person(id, role);
	expect(await a.act("role", { userId: a.id, role: "OWNER" })).toBe(403);
	for (const r of ["ADMIN", "OWNER"])
		expect(await a.act("invite", { email: a.email, role: r })).toBe(403);
});
test.each(["remove", "role"])("parallel final owner %s", async (op) => {
	const { id, a } = await org(),
		b = await person(id, "OWNER");
	const run = (p: typeof a) =>
		p.act(op, { userId: p.id, ...(op === "role" ? { role: "MEMBER" } : {}) });
	expect(
		await race(
			id,
			() => run(a),
			() => run(b),
		),
	).toEqual([201, 409]);
	expect(
		await db.membership.count({
			where: { tenantId: id, role: "OWNER", active: true },
		}),
	).toBe(1);
});
test.each(["remove", "role"])(
	"membership change and in-flight write %s",
	async (op) => {
		const { id, a } = await org(),
			b = await person(id, "ADMIN"),
			p = await person();
		const inv = await invite(b, p.email);
		const status = await race(
			id,
			() =>
				a.act(op, {
					userId: b.id,
					...(op === "role" ? { role: "MEMBER" } : {}),
				}),
			() => b.act("rename", { name: "two" }),
		);
		expect([
			[201, 201],
			[201, 403],
		]).toContainEqual(status);
		expect(await b.act("rename", { name: "three" })).toBe(403);
		expect(await p.act("accept", { code: inv.code })).toBe(403);
	},
);
test.each(["expired", "revoked", "wrong", "email", "reissue", "disabled"])(
	"invite %s",
	async (kind) => {
		const { a, id } = await org(),
			p = await person();
		const inv = await invite(a, p.email);
		if (kind === "expired")
			await db.invitation.update({
				where: { id: inv.id },
				data: { expires: new Date(0) },
			});
		if (kind === "revoked")
			expect(await a.act("revoke", { id: inv.id })).toBe(201);
		if (kind === "disabled")
			await db.tenant.update({ where: { id }, data: { status: "disabled" } });
		if (kind === "reissue") await invite(a, p.email);
		expect(
			await (kind === "email" ? a : p).act("accept", {
				code: kind === "wrong" ? secret() : inv.code,
			}),
		).toBe(403);
		expect(await db.membership.count({ where: { tenantId: id } })).toBe(1);
	},
);
test.each([true, false])("invite accept vs revoke %s", async (revoke) => {
	const { a, id } = await org(),
		p = await person(),
		inv = await invite(a, p.email);
	for (const method of ["GET", "HEAD"])
		expect(
			(
				await fetch(url + "/v1/customer/command", {
					method,
					headers: { cookie: p.cookie },
				})
			).status,
		).toBe(404);
	expect(await db.membership.count({ where: { tenantId: id } })).toBe(1);
	const accept = () => p.act("accept", { code: inv.code });
	expect(
		await race(
			id,
			accept,
			revoke ? () => a.act("revoke", { id: inv.id }) : accept,
		),
	).toEqual([201, 403]);
	expect(await accept()).toBe(403);
	const row = await db.invitation.findUniqueOrThrow({ where: { id: inv.id } });
	expect(await db.membership.count({ where: { tenantId: id } })).toBe(
		row.used ? 2 : 1,
	);
});
test("logout and write serialize", async () => {
	const { a, id } = await org();
	const status = await race(
		id,
		() => a.act("rename", { name: "safe" }),
		async () => {
			await new Promise((r) => setTimeout(r, 45));
			return (await a.send({}, "logout")).status;
		},
	);
	expect(status).toEqual([201, 201]);
	expect(await a.act("dashboard")).toBe(401);
});
test("OAuth grant fences membership version and selection", async () => {
	const { a, id } = await org(),
		b = await person(id, "OWNER");
	const grant = await db.$transaction((tx) =>
		requireConnectionOwner(tx, a.digest, id),
	);
	await b.act("role", { userId: a.id, role: "ADMIN" });
	await b.act("role", { userId: a.id, role: "OWNER" });
	await expect(
		db.$transaction((tx) => requireConnectionOwner(tx, a.digest, id, grant)),
	).rejects.toThrow();
});

test("production host-only session and HTTPS origin", async () => {
	const { issue, origin: configured } = await import("../src/customer-auth");
	const env = process.env as Record<string, string | undefined>;
	const previous = env.NODE_ENV;
	try {
		env.NODE_ENV = "production";
		env.APP_URL = "http://127.0.0.1";
		expect(configured).toThrow();
		const cookie = jest.fn();
		issue({ cookie } as never, "session", secret(), 480);
		const [name, , options] = cookie.mock.calls[0];
		expect(name).toBe("__Host-booking-session");
		expect(options).toMatchObject({
			path: "/",
			secure: true,
			httpOnly: true,
			sameSite: "lax",
		});
		expect(options.domain).toBeUndefined();
	} finally {
		env.NODE_ENV = previous;
		env.APP_URL = origin;
	}
});

test("operator request auditing and no implicit membership", async () => {
	const { id } = await org();
	const { slug } = await db.tenant.findUniqueOrThrow({ where: { id } });
	const staff = await db.salesperson.create({
		data: {
			tenant_id: id,
			display_name: "fixture",
			graph_user_id: randomUUID(),
			timezone: "UTC",
		},
	});
	const customer = await db.customer.create({
		data: { tenant_id: id, email: "fixture@example.invalid" },
	});
	const booking = await db.booking.create({
		data: {
			tenant_id: id,
			customer_id: customer.id,
			salesperson_id: staff.id,
			status: "confirmed",
			start_at_utc: new Date(),
			end_at_utc: new Date(Date.now() + 3600000),
			idempotency_key: randomUUID(),
		},
	});
	const base = slug + "/bookings",
		headers = {
			"x-admin-api-key": config.adminApiKey,
			"x-tenant-id": id,
			"content-type": "application/json",
		};
	for (const path of [
		base,
		base + "/" + booking.id + "/links",
		base + "/" + booking.id + "/reinvite",
		"attendance/" + booking.id,
	]) {
		const post = /reinvite|attendance/.test(path);
		const r = await fetch(url + "/v1/internal/" + path, {
			headers,
			method: post ? "POST" : "GET",
			body: post ? '{"status":"attended"}' : undefined,
		});
		expect(r.status).toBe(post ? 201 : 200);
	}
	expect(
		await db.auditLog.count({
			where: { tenant_id: id, actor_type: "operator" },
		}),
	).toBe(4);
	expect((await fetch(url + "/v1/customer/me", { headers })).status).toBe(401);
});
