import {CustomerController} from "../src/customer.controller";
import {hash,secret} from "../src/customer-auth";
import { application, digest } from "../src/services/graph-binding";
import { GraphFailure } from "../src/clients/graph.client";
import { GraphReconciliationService } from "../src/services/graph-reconciliation.service";
import { slotTransaction } from "../src/services/slot-lock";
import { DateTime } from "luxon";

import { WebhooksController } from "../src/webhooks.controller";
import { WEBHOOK_QUEUE } from "../src/queue/webhook.queue";
import { Controller, Post } from "@nestjs/common";
import {
	buildAvailabilityContext,
	slotOverlapsBusy,
} from "../src/services/slot-policy";
import { randomUUID } from "node:crypto";
import { INestApplication, Module, ValidationPipe } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { prisma } from "../src/prisma";
import { PublicController } from "../src/public.controller";
import { BookingService } from "../src/services/booking.service";

const service = new BookingService();
const worker = new GraphReconciliationService();
// The cron job has no production HTTP route. This adapter is confined to the test module.
@Controller("test-only")
class CronAdapter {
	@Post("expire")
	async expire() {
		return service.expireHolds();
	}
}
@Module({
	controllers: [PublicController, WebhooksController, CronAdapter, CustomerController],
	providers: [
		{ provide: BookingService, useValue: service },
		{
			provide: WEBHOOK_QUEUE,
			useValue: {
				enqueue: async ({ jobId }: { jobId: string }) =>
					worker.handleWebhookJob(
						await prisma.webhookJob.findUniqueOrThrow({ where: { id: jobId } }),
					),
			},
		},
	],
})
class BookingTestModule {}

const slug = "qa-" + randomUUID();
const inbox: { to: string; body: string }[] = [];
let app: INestApplication;
let origin: string;
let tenantId: string;
let sequence = 0;
const previousGraph = process.env.GRAPH_ENABLED;
beforeAll(async () => {
	process.env.GRAPH_ENABLED = "1";
	Object.assign(service, {
		mailSender: {
			send: async (message: (typeof inbox)[number]) => {
				inbox.push(message);
			},
		},
		graph: {
			getBusySlots: async () => [],
			createEvent: async () => {
				throw new Error("mock offline");
			},
		},
	});
	const tenant = await prisma.tenant.create({
		data: {
			slug,
			name: slug,
			status: "active",
			public_timezone: "UTC",
			public_business_hours: {
				slot_minutes: 30,
				max_days_ahead: 30,
				weekly: {
					sat: { open: "09:00", close: "18:00" },
					sun: { open: "09:00", close: "18:00" },
				},
			},
			public_booking_enabled: true,
			m365_tenant_id: "mock",
			salespersons: {
				create: {
					display_name: "Fixture",
					graph_user_id: "mock",
					timezone: "UTC",
				},
			},
		},
	});
	tenantId = tenant.id;
	await prisma.tenant.create({
		data: {
			slug: slug + "-other",
			name: "other",
			public_timezone: "UTC",
			public_business_hours: {
				slot_minutes: 30,
				max_days_ahead: 30,
				weekly: {
					sat: { open: "09:00", close: "18:00" },
					sun: { open: "09:00", close: "18:00" },
				},
			},
			public_booking_enabled: true,
		},
	});
	app = await NestFactory.create(BookingTestModule, { logger: false });
	app.useGlobalPipes(
		new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }),
	);
	await app.listen(0, "127.0.0.1");
	origin = await app.getUrl();
});
afterAll(async () => {
	await app?.close();
	await prisma.$disconnect();
	if (previousGraph === undefined) delete process.env.GRAPH_ENABLED;
	else process.env.GRAPH_ENABLED = previousGraph;
});

async function post(
	path: string,
	body: object,
	key: string = randomUUID(),
	organization = slug,
) {
	const result = await fetch(
		origin + "/v1/public/" + organization + "/" + path,
		{
			method: "POST",
			headers: { "content-type": "application/json", "idempotency-key": key },
			body: JSON.stringify(body),
		},
	);
	return { status: result.status, data: await result.json() };
}

async function pending() {
	const start = new Date().setUTCHours(
		9 + (++sequence % 8) + 24 * (4 + Math.floor(sequence / 8)),
		0,
		0,
		0,
	);
	const input = {
		start_at: new Date(start).toISOString(),
		end_at: new Date(start + 1800000).toISOString(),
		customer: { email: "fixture@example.invalid" },
	};
	const hold = await post("holds", input);
	expect(hold.status).toBe(201);
	expect(Object.keys(hold.data).sort()).toEqual([
		"booking_id",
		"end_at_utc",
		"hold",
		"id",
		"start_at_utc",
		"status",
	]);
	const id = hold.data.id as string;
	const verification = await post("auth/verify-email", { booking_id: id });
	expect(verification.data).toEqual({ status: "sent" });
	const url = inbox[inbox.length - 1]?.body.match(/https?:\/\/\S+/)?.[0];
	if (!url) throw new Error("Mock verification mail missing");
	const token = new URL(url).searchParams.get("token");
	if (!token) throw new Error("Mock verification link missing");
	return { id, token, input };
}

function range(day: number, hour = 10, minute = 0, length = 30) {
	const start = new Date().setUTCHours(day * 24 + hour, minute, 0, 0);
	return {
		start_at: new Date(start).toISOString(),
		end_at: new Date(start + length * 60000).toISOString(),
		customer: { email: "fixture@example.invalid" },
	};
}
async function booked() {
	const b = await pending();
	const r = await post("confirm", { token: b.token });
	expect(r.status).toBe(201);
	const token = new URL(r.data.reschedule_url).searchParams.get("token");
	return {
		...b,
		move: (s: ReturnType<typeof range>) =>
			post("bookings/" + b.id + "/reschedule", {
				token,
				new_start_at: s.start_at,
				new_end_at: s.end_at,
			}),
	};
}
type Result = { status: number };
async function race(label: string, ...jobs: (() => Promise<Result>)[]) {
	let results!: Promise<Result[]>;
	const mail = inbox.length;
	await prisma.$transaction(async (tx) => {
		await tx.$queryRaw`SELECT id FROM tenants WHERE id=${tenantId}::uuid FOR UPDATE`;
		results = Promise.all(jobs.map((j) => j()));
		for (let n = 0; n < 100; n++) {
			await tx.$executeRaw`SELECT pg_stat_clear_snapshot()`;
			const [row] = await tx.$queryRaw<
				{ n: number }[]
			>`SELECT count(*)::int n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND cardinality(pg_blocking_pids(pid))>0`;
			if (row.n >= jobs.length) return;
			await new Promise((resolve) => setTimeout(resolve, 15));
		}
		throw new Error("missing lock wait");
	});
	const statuses = (await results).map((r) => r.status).sort();
	const rows = await prisma.booking.findMany({
		where: {
			tenant_id: tenantId,
			status: { in: ["hold", "pending_verify", "confirmed"] },
		},
		include: { hold: true },
	});
	for (const a of rows)
		for (const b of rows)
			if (a.id < b.id && a.salesperson_id === b.salesperson_id)
				expect(
					+a.end_at_utc + 600000 <= +b.start_at_utc ||
						+b.end_at_utc + 600000 <= +a.start_at_utc,
				).toBe(true);
	console.info(
		"T06",
		label,
		statuses.join("/"),
		"wait",
		jobs.length,
		"staff",
		new Set(rows.map((b) => b.salesperson_id)).size,
		"confirmed",
		rows.filter((b) => b.status === "confirmed").length,
		"holds",
		rows.filter((b) => b.hold).length,
		"receipts",
		await prisma.idempotencyKey.count({ where: { tenant_id: tenantId } }),
		"sent",
		inbox.length - mail,
	);
	return statuses;
}
test.each([
	[-1, 10, 0, 30],
	[31, 10, 0, 30],
	[2, 8, 0, 30],
	[2, 18, 0, 30],
	[2, 10, 1, 30],
	[2, 10, 0, 60],
	[2, 10, 0, -1],
	[2, 23, 30, 60],
])("invalid day %i hour %i minute %i length %i", async (d, h, m, l) => {
	expect((await post("holds", range(d, h, m, l))).status).toBe(400);
});
test("closure and lead time block list and writes", async () => {
	const t = await prisma.tenant.findUniqueOrThrow({ where: { id: tenantId } });
	const date = range(2).start_at.slice(0, 10);
	for (const rule of [{ closed_dates: [date] }, { lead_time_minutes: 5000 }]) {
		await prisma.tenant.update({
			where: { id: tenantId },
			data: { public_business_hours: rule },
		});
		expect(await service.getAvailabilityPublic(slug, undefined, date)).toEqual(
			[],
		);
		expect((await post("holds", range(2, 10, 0, 60))).status).toBe(400);
	}
	await prisma.tenant.update({
		where: { id: tenantId },
		data: { public_business_hours: t.public_business_hours! },
	});
});
test.each(["2030-03-10", "2030-11-03"])(
	"DST transition %s unavailable",
	(date) => {
		const context = buildAvailabilityContext;
		const cfg = {
			public_business_hours: {
				max_days_ahead: 36500,
				weekly: { sun: { open: "00:00", close: "05:00" } },
			},
		};
		expect(context(cfg, date, "America/New_York")).toBeNull();
		expect(
			context(cfg, date, "Asia/Tokyo")?.slots[0].start_at_utc.slice(0, 10),
		).toBe(DateTime.fromISO(date).minus({ days: 1 }).toISODate());
	},
);
test.each([
	[0, 30, 0, true],
	[-10, 10, 0, true],
	[10, 40, 0, true],
	[-1, 31, 0, true],
	[5, 15, 0, true],
	[30, 60, 0, false],
	[39, 60, 10, true],
	[40, 60, 10, false],
])("overlap %i to %i buffer %i", (a, b, pad, expected) => {
	const iso = (minute: number) =>
		new Date(Number(minute) * 60000).toISOString();
	expect(
		slotOverlapsBusy(
			{ start_at_utc: iso(0), end_at_utc: iso(30) },
			[{ startUtc: iso(Number(a)), endUtc: iso(Number(b)) }],
			pad,
		),
	).toBe(expected);
});
test("hold vs hold and buffer", async () => {
	expect(
		await race(
			"hold",
			() => post("holds", range(8)),
			() => post("holds", range(8)),
		),
	).toEqual([201, 409]);
	expect((await post("holds", range(8, 10, 30))).status).toBe(409);
	expect(
		(
			await service.getAvailabilityPublic(
				slug,
				undefined,
				range(8).start_at.slice(0, 10),
			)
		).some((s) => s.start_at_utc === range(8, 10, 30).start_at),
	).toBe(false);
});
test("hold vs move", async () => {
	const a = await booked();
	expect(
		await race(
			"hold-move",
			() => post("holds", range(9)),
			() => a.move(range(9)),
		),
	).toEqual([201, 409]);
});
test("move vs move", async () => {
	const a = await booked(),
		b = await booked();
	expect(
		await race(
			"move",
			() => a.move(range(10)),
			() => b.move(range(10)),
		),
	).toEqual([201, 409]);
	expect(
		await prisma.booking.count({
			where: {
				id: { in: [a.id, b.id] },
				start_at_utc: {
					in: [new Date(a.input.start_at), new Date(b.input.start_at)],
				},
			},
		}),
	).toBe(1);
});
test("confirm vs move", async () => {
	const a = await booked(),
		b = await pending();
	expect(
		await race(
			"confirm-move",
			() => a.move(b.input),
			() => post("confirm", { token: b.token }),
		),
	).toEqual([201, 409]);
});
test("confirm vs expiry", async () => {
	const b = await pending();
	await prisma.hold.update({
		where: { booking_id: b.id },
		data: { expires_at_utc: new Date(0) },
	});
	expect(
		await race(
			"expiry",
			() => post("confirm", { token: b.token }),
			async () => {
				const r = await fetch(origin + "/test-only/expire", { method: "POST" });
				expect((await r.json()).expiredBookings).toBeGreaterThanOrEqual(1);
				return r;
			},
		),
	).toEqual([201, 403]);
	expect(
		(await prisma.booking.findUniqueOrThrow({ where: { id: b.id } })).status,
	).toBe("expired");
});
test("Graph changed and deleted require review", async () => {
	const a = await booked();
	const b = await prisma.booking.findUniqueOrThrow({ where: { id: a.id } });
	const occupied = await post("holds", range(18));
	expect(occupied.status).toBe(201);
	const resource_id = randomUUID();
	await prisma.graphEvent.create({
		data: {
			booking_id: a.id,
			event_id: resource_id,
			organizer_user_id: "mock",
			iCalUId: "mock",
			etag: "mock",
			updated_at: new Date(),
		},
	});
	const subscriptionId = randomUUID(),
		clientState = randomUUID();
	await prisma.graphSubscription.create({
		data: {
			tenant_id: tenantId,
			salesperson_id: b.salesperson_id,
			subscription_id: subscriptionId,
			secret_hash: digest(clientState),
			directory: "mock",
			mailbox: "mock",
			state: "active",
			tenant_epoch: 0,
			staff_epoch: 0,
			application: application(),
			resource: "users/mock/events",
			expires_at: new Date(Date.now() + 60000),
		},
	});
	const notify = (changeType: string) =>
		fetch(origin + "/v1/webhooks/graph", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				value: [
					{
						subscriptionId,
						clientState,
						changeType,
						tenantId: "mock",
						resource: "users/mock/events/" + resource_id,
						subscriptionExpirationDateTime: new Date(
							Date.now() + 60000,
						).toISOString(),
						resourceData: { id: resource_id },
						id: randomUUID(),
					},
				],
			}),
		});
	Object.assign(worker, {
		graph: {
			getEvent: async () => ({
				eventId: resource_id,
				startUtc: range(18).start_at,
				endUtc: range(18).end_at,
			}),
		},
	});
	expect(
		await race(
			"external",
			() => a.move(range(11)),
			() => notify("updated"),
		),
	).toEqual([201, 202]);
	Object.assign(worker, {
		graph: {
			getEvent: async () => {
				throw new GraphFailure(404);
			},
		},
	});
	expect((await notify("deleted")).status).toBe(202);
	expect(
		await prisma.auditLog.count({
			where: {
				tenant_id: tenantId,
				action: "calendar_review_required",
				target_id: occupied.data.id,
			},
		}),
	).toBe(1);
	expect(
		await prisma.auditLog.count({
			where: { action: "calendar_review_required", target_id: a.id },
		}),
	).toBe(2);
	expect(
		(
			await prisma.booking.findUniqueOrThrow({ where: { id: a.id } })
		).start_at_utc.toISOString(),
	).toBe(range(11).start_at);
});
test("fresh Graph busy and offline block holds, confirmation and moves", async () => {
	const a = await booked(),
		b = await pending();
	const graph = (service as any).graph;
	const original = graph.getBusySlots;
	try {
		for (const status of [409, 503]) {
			graph.getBusySlots = async (
				_: string,
				__: string,
				startUtc: string,
				endUtc: string,
			) => {
				if (status === 503) throw new Error("offline");
				return [{ startUtc, endUtc }];
			};
			expect((await post("holds", range(12))).status).toBe(status);
			expect((await a.move(range(12))).status).toBe(status);
			expect((await post("confirm", { token: b.token })).status).toBe(status);
		}
		expect(
			(
				await prisma.booking.findUniqueOrThrow({ where: { id: a.id } })
			).start_at_utc.toISOString(),
		).toBe(a.input.start_at);
	} finally {
		graph.getBusySlots = original;
	}
});
test("rollback and unique violation preserve booking", async () => {
	const a = await booked();
	const row = await prisma.booking.findUniqueOrThrow({ where: { id: a.id } });
	await expect(
		slotTransaction(tenantId, async (tx) => {
			await tx.booking.update({
				where: { id: a.id },
				data: { status: "canceled" },
			});
			throw new Error("rollback");
		}),
	).rejects.toThrow("rollback");
	await expect(
		slotTransaction(tenantId, (tx) =>
			tx.booking.create({
				data: { ...row, id: randomUUID(), idempotency_key: randomUUID() },
			}),
		),
	).rejects.toMatchObject({ status: 409 });
	expect(
		(await prisma.booking.findUniqueOrThrow({ where: { id: a.id } })).status,
	).toBe("confirmed");
});
test("lock timeout and retry", async () => {
	const key = randomUUID();
	await prisma.$transaction(async (tx) => {
		await tx.$queryRaw`SELECT id FROM tenants WHERE id=${tenantId}::uuid FOR UPDATE`;
		expect((await post("holds", range(13), key)).status).toBe(409);
	});
	expect(
		await race(
			"retry",
			() => post("holds", range(13), key),
			() => post("holds", range(13), key),
		),
	).toEqual([201, 201]);
	expect(
		await prisma.booking.count({
			where: { tenant_id: tenantId, idempotency_key: key },
		}),
	).toBe(1);
}, 10000);
test("partial legacy overlap blocks insert, confirmation and move", async () => {
	const a = await booked(),
		b = await pending();
	const row = await prisma.booking.findUniqueOrThrow({ where: { id: a.id } });
	const legacy = await prisma.booking.create({
		data: {
			...row,
			id: randomUUID(),
			idempotency_key: randomUUID(),
			start_at_utc: new Date(Date.parse(b.input.start_at) + 15 * 60000),
			end_at_utc: new Date(Date.parse(b.input.end_at) + 15 * 60000),
		},
	});
	try {
		expect((await post("confirm", { token: b.token })).status).toBe(409);
		const next = range(19);
		await prisma.booking.update({
			where: { id: legacy.id },
			data: {
				start_at_utc: new Date(Date.parse(next.start_at) - 15 * 60000),
				end_at_utc: new Date(Date.parse(next.end_at) - 15 * 60000),
			},
		});
		expect((await post("holds", next)).status).toBe(409);
		expect((await a.move(next)).status).toBe(409);
		expect(
			(await prisma.booking.findUniqueOrThrow({ where: { id: a.id } }))
				.start_at_utc,
		).toEqual(row.start_at_utc);
	} finally {
		await prisma.booking.delete({ where: { id: legacy.id } });
	}
});
test("expired exact hold is retired before reschedule", async () => {
	const a = await booked();
	const dest = range(20);
	const hold = await post("holds", dest);
	await prisma.hold.update({
		where: { booking_id: hold.data.id },
		data: { expires_at_utc: new Date(0) },
	});
	expect((await a.move(dest)).status).toBe(201);
	expect(
		(await prisma.booking.findUniqueOrThrow({ where: { id: hold.data.id } }))
			.status,
	).toBe("expired");
});
test("two staff and independent organization", async () => {
	const other = await prisma.tenant.findUniqueOrThrow({
		where: { slug: slug + "-other" },
	});
	for (const tenant_id of [tenantId, other.id])
		await prisma.salesperson.create({
			data: {
				tenant_id,
				display_name: "Second",
				graph_user_id: "extra",
				timezone: "UTC",
			},
		});
	const jobs = [
		() => post("holds", range(15)),
		() => post("holds", range(15)),
		() => post("holds", range(15)),
	];
	const [local, remote] = await Promise.all([
		race("auto", ...jobs),
		post("holds", range(15), randomUUID(), other.slug),
	]);
	expect(local).toEqual([201, 201, 409]);
	expect(remote.status).toBe(201);
	expect(
		new Set(
			(
				await prisma.booking.findMany({
					where: {
						tenant_id: { in: [tenantId, other.id] },
						start_at_utc: new Date(range(15).start_at),
					},
				})
			).map((r) => r.salesperson_id),
		).size,
	).toBe(3);
});

test("parallel changes to the same time on different staff", async () => {
	await prisma.salesperson.upsert({
		where: {
			tenant_id_graph_user_id: { tenant_id: tenantId, graph_user_id: "extra" },
		},
		update: {},
		create: {
			tenant_id: tenantId,
			graph_user_id: "extra",
			display_name: "Second",
			timezone: "UTC",
		},
	});
	const a = await booked(),
		b = await booked();
	expect(
		await race(
			"two-moves",
			() => a.move(range(21)),
			() => b.move(range(21)),
		),
	).toEqual([201, 201]);
	const moved = await prisma.booking.findMany({
		where: {
			id: { in: [a.id, b.id] },
			start_at_utc: new Date(range(21).start_at),
		},
	});
	expect(new Set(moved.map((row) => row.salesperson_id)).size).toBe(2);
});

test("deadlock aborts one transaction, retry succeeds", async () => {
	const other = await prisma.tenant.findUniqueOrThrow({
		where: { slug: slug + "-other" },
	});
	let signal!: () => void;
	const both = new Promise<void>((resolve) => {
		signal = resolve;
	});
	let ready = 0;
	const force = (first: string, second: string) =>
		slotTransaction(first, async (tx) => {
			if (++ready === 2) signal();
			await both;
			await tx.$queryRaw`SELECT id FROM tenants WHERE id=${second}::uuid FOR UPDATE`;
			return 201;
		}).catch((err) => err.status);
	expect(
		(
			await Promise.all([force(tenantId, other.id), force(other.id, tenantId)])
		).sort(),
	).toEqual([201, 409]);
	expect((await post("holds", range(16))).status).toBe(201);
}, 10000);

test("old Graph snapshot rejected even when empty", async () => {
	const t = await prisma.tenant.findUniqueOrThrow({
		where: { id: tenantId },
		include: { salespersons: true },
	});
	const slot = range(17),
		start = new Date(slot.start_at),
		end = new Date(slot.end_at);
	const check = await (service as any).snapshot(t, t.salespersons, start, end);
	const now = jest.spyOn(Date, "now").mockReturnValue(Date.now() + 16000);
	try {
		expect(() => check(t, t.salespersons[0], start, end)).toThrow(
			"Calendar unavailable",
		);
	} finally {
		now.mockRestore();
	}
});

test("read-only inspection detects synthetic overlaps without altering rows", async () => {
	const { checkSlots } = await import("../src/cli/check_slots");
	const source = await booked();
	const a = await prisma.booking.findUniqueOrThrow({
		where: { id: source.id },
	});
	const shared = { ...a, id: randomUUID(), idempotency_key: randomUUID() };
	await prisma.booking.create({
		data: { ...shared, end_at_utc: new Date(+a.end_at_utc + 60000) },
	});
	const before = await prisma.booking.count();
	const report = await checkSlots([
		{
			tenant: tenantId,
			staff: a.salesperson_id,
			busy: [
				{
					start: a.start_at_utc.toISOString(),
					end: a.end_at_utc.toISOString(),
				},
			],
		},
	]);
	expect(report.partial).toBeGreaterThan(0);
	expect(report.external_overlap).toBeGreaterThan(0);
	expect(await prisma.booking.count()).toBe(before);
	await prisma.booking.delete({ where: { id: shared.id } });
});

test("midnight DST transition closes just the transition day", () => {
	const tenant = {
		public_business_hours: {
			weekly: {
				sat: { open: "09:00", close: "12:00" },
				sun: { open: "09:00", close: "12:00" },
			},
		},
	};
	const clock = DateTime.utc(2030, 9, 7, 11);
	expect(
		buildAvailabilityContext(tenant, "2030-09-07", "America/Santiago", clock)
			?.slots.length,
	).toBe(3);
	expect(
		buildAvailabilityContext(tenant, "2030-09-08", "America/Santiago", clock),
	).toBeNull();
	expect(
		buildAvailabilityContext(tenant, "2030-09-09", "America/Santiago", clock)
			?.slots.length,
	).toBe(9);
});
test("invalid closure dates fail closed on both list and hold", async () => {
	const t = await prisma.tenant.findUniqueOrThrow({ where: { id: tenantId } });
	try {
		await prisma.tenant.update({
			where: { id: tenantId },
			data: { public_business_hours: { closed_dates: ["2030-02-30"] } },
		});
		const input = range(2, 10, 0, 60);
		const list = await fetch(
			origin +
				"/v1/public/" +
				slug +
				"/availability?date=" +
				input.start_at.slice(0, 10),
		);
		expect(list.status).toBe(503);
		expect((await post("holds", input)).status).toBe(503);
	} finally {
		await prisma.tenant.update({
			where: { id: tenantId },
			data: { public_business_hours: t.public_business_hours! },
		});
	}
});
test("disconnect during Graph lookup invalidates the in-flight decision", async () => {
	const t = await prisma.tenant.findUniqueOrThrow({
		where: { id: tenantId },
		include: { salespersons: true },
	});
	const start = new Date(range(23).start_at),
		end = new Date(range(23).end_at);
	const check = await (service as any).snapshot(t, t.salespersons, start, end);
	expect(() =>
		check({ ...t, m365_tenant_id: null }, t.salespersons[0], start, end),
	).toThrow("Calendar unavailable");
});

test("Graph overlaps real hold, confirmation and cancellation under T06 locks", async () => {
	const p = await prisma.salesperson.findFirstOrThrow({
		where: { tenant_id: tenantId, graph_user_id: "mock" },
	});
	await prisma.graphSubscription.updateMany({
		where: { tenant_id: tenantId, state: "active" },
		data: { state: "retired" },
	});
	const clientState = randomUUID(),
		subscriptionId = randomUUID();
	await prisma.graphSubscription.create({
		data: {
			tenant_id: tenantId,
			salesperson_id: p.id,
			subscription_id: subscriptionId,
			resource: "users/mock/events",
			state: "active",
			secret_hash: digest(clientState),
			directory: "mock",
			mailbox: "mock",
			application: application(),
			tenant_epoch: 0,
			staff_epoch: 0,
			expires_at: new Date(Date.now() + 360000),
		},
	});
	const input = { ...range(24), salesperson_id: p.id };
	const notify = (changeType: string) =>
		fetch(origin + "/v1/webhooks/graph", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				value: [
					{
						id: randomUUID(),
						changeType,
						clientState,
						subscriptionId,
						tenantId: "mock",
						resource: "users/mock/events/foreign",
						subscriptionExpirationDateTime: new Date(
							Date.now() + 360000,
						).toISOString(),
					},
				],
			}),
		});
	Object.assign(worker, {
		graph: {
			getEvent: async () => ({
				eventId: "foreign",
				startUtc: input.start_at,
				endUtc: input.end_at,
			}),
		},
	});
	expect(
		await race(
			"graph-hold",
			() => post("holds", input),
			() => notify("created"),
		),
	).toEqual([201, 202]);
	const b = await prisma.booking.findFirstOrThrow({
		where: {
			tenant_id: tenantId,
			salesperson_id: p.id,
			start_at_utc: new Date(input.start_at),
		},
	});
	await post("auth/verify-email", { booking_id: b.id });
	const token = new URL(
		inbox[inbox.length - 1].body.match(/https?:\/\/\S+/)![0],
	).searchParams.get("token");
	let cancel: string | null = null;
	expect(
		await race(
			"graph-confirm",
			async () => {
				const response = await post("confirm", { token });
				cancel = new URL(response.data.cancel_url).searchParams.get("token");
				return response;
			},
			() => notify("updated"),
		),
	).toEqual([201, 202]);
	expect(
		await prisma.auditLog.count({
			where: { target_id: b.id, action: "calendar_review_required" },
		}),
	).toBe(1);
	Object.assign(worker, {
		graph: {
			getEvent: async () => {
				throw new GraphFailure(404);
			},
		},
	});
	expect(
		await race(
			"graph-cancel",
			() => post("bookings/" + b.id + "/cancel", { token: cancel }),
			() => notify("deleted"),
		),
	).toEqual([201, 202]);
	expect(
		(await prisma.booking.findUniqueOrThrow({ where: { id: b.id } })).status,
	).toBe("canceled");
});

test("T08 organization change and anonymous hold share tenant lock",async()=>{
 const issuer="https://provider.invalid";
 process.env.OIDC_ISSUER=issuer;
 process.env.APP_URL=origin;
 const token=secret(),expires=new Date(Date.now()+60000);
 const user=await prisma.user.create({data:{issuer,sub:randomUUID(),email:"fixture@example.invalid"}});
 await prisma.membership.create({data:{userId:user.id,tenantId,role:"OWNER"}});
 await prisma.customerSession.create({data:{userId:user.id,tenantId,digest:hash(token),expires,idle:expires}});
 const rename=()=>fetch(origin+"/v1/customer/command",{method:"POST",headers:{origin,"content-type":"application/json","x-manage":"1",cookie:"booking-session="+token},body:JSON.stringify({op:"rename",tenantId,name:"updated"})});
 expect(await race("rename-hold",rename,()=>post("holds",range(26)))).toEqual([201,201]);
 expect((await prisma.tenant.findUniqueOrThrow({where:{id:tenantId}})).name).toBe("updated");
});
