import { randomUUID } from "node:crypto";
import { Module, INestApplication } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { GraphFailure } from "../src/clients/graph.client";
import { prisma } from "../src/prisma";
import { WebhooksController } from "../src/webhooks.controller";
import { WEBHOOK_QUEUE } from "../src/queue/webhook.queue";
import { GraphSubscriptionWorker } from "../src/services/graph-subscription.worker";
import { GraphReconciliationService } from "../src/services/graph-reconciliation.service";
import { WebhookWorker } from "../src/services/webhook.worker";
import { binding } from "../src/services/graph-binding";

const jobs: string[] = [];
const queue = {
	enqueue: async ({ jobId }: { jobId: string }) => {
		jobs.push(jobId);
	},
	dequeue: async () => null,
};
@Module({
	controllers: [WebhooksController],
	providers: [{ provide: WEBHOOK_QUEUE, useValue: queue }],
})
class HookModule {}
let app: INestApplication, url: string;
const previous = process.env.GRAPH_ENABLED;
beforeAll(async () => {
	process.env.GRAPH_ENABLED = "1";
	app = await NestFactory.create(HookModule, { logger: false });
	await app.listen(0, "127.0.0.1");
	url = (await app.getUrl()) + "/v1/webhooks/graph";
});
afterAll(async () => {
	await app.close();
	await prisma.$disconnect();
	if (previous === undefined) delete process.env.GRAPH_ENABLED;
	else process.env.GRAPH_ENABLED = previous;
});
beforeEach(() => {
	jobs.length = 0;
});
const post = (body: unknown) =>
	fetch(url, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
const read = (id: string) =>
	prisma.webhookJob.findUniqueOrThrow({ where: { id } });
const start = new Date(Date.now() + 86400000);
const end = new Date(+start + 3600000);
const event = (eventId: string) => ({
	eventId,
	startUtc: start.toISOString(),
	endUtc: end.toISOString(),
	etag: "opaque",
});
const getEvent = jest.fn(
	async (_directory: string, _mail: string, id: string) => event(id),
);
const reconciliation = new GraphReconciliationService();
const calendarIds = jest.fn(async () => ["outside"]);
Object.assign(reconciliation, { graph: { getEvent, calendarIds } });
const worker = new WebhookWorker(queue, reconciliation);
const processJob = (jobId: string) => worker.processItem({ jobId });
async function setup() {
	const directory = randomUUID(),
		mailbox = randomUUID();
	const t = await prisma.tenant.create({
		data: {
			name: "fixture",
			slug: randomUUID(),
			status: "active",
			m365_tenant_id: directory,
			salespersons: {
				create: {
					graph_user_id: mailbox,
					display_name: "fixture",
					timezone: "UTC",
				},
			},
		},
		include: { salespersons: true },
	});
	const staff = t.salespersons[0].id;
	const subscriptions = new GraphSubscriptionWorker();
	let secret = "",
		sub = "";
	const createSubscription = async (
		_: string,
		input: { clientState: string; expirationUtc: string },
	) => {
		secret = input.clientState;
		sub = randomUUID();
		return { subscriptionId: sub, expiresAtUtc: input.expirationUtc };
	};
	const renewSubscription = jest.fn(
		async (_: string, subscriptionId: string, expiresAtUtc: string) => ({
			subscriptionId,
			expiresAtUtc,
		}),
	);
	const removeSubscription = jest.fn(async () => {});
	Object.assign(subscriptions, {
		graph: { createSubscription, renewSubscription, removeSubscription },
	});
	await subscriptions.sync(staff);
	const current = () =>
		prisma.graphSubscription.findUniqueOrThrow({
			where: { subscription_id: sub },
		});
	const s = await current();
	const notify = (extra: Record<string, unknown> = {}) => ({
		subscriptionId: sub,
		tenantId: directory,
		clientState: secret,
		resource: "users/" + mailbox + "/events/shared",
		changeType: "updated",
		subscriptionExpirationDateTime: s.expires_at.toISOString(),
		...extra,
	});
	const customer = await prisma.customer.create({
		data: { tenant_id: t.id, email: "fixture@example.invalid" },
	});
	const reserve = () =>
		prisma.booking.create({
			data: {
				tenant_id: t.id,
				salesperson_id: staff,
				customer_id: customer.id,
				start_at_utc: start,
				end_at_utc: end,
				idempotency_key: randomUUID(),
				status: "confirmed",
			},
		});
	const audits = () =>
		prisma.auditLog.count({
			where: { tenant_id: t.id, action: "calendar_review_required" },
		});
	const send = async (extra: Record<string, unknown> = {}) => {
		const before = jobs.length;
		expect((await post({ value: [notify(extra)] })).status).toBe(202);
		expect(jobs.length).toBe(before + 1);
		return jobs[before];
	};
	return {
		t,
		s,
		staff,
		directory,
		mailbox,
		subscriptions,
		notify,
		current,
		renewSubscription,
		removeSubscription,
		send,
		reserve,
		audits,
	};
}
test("validation challenge is plaintext and separate from JSON", async () => {
	const r = await fetch(url + "?validationToken=sample%2Bvalue", {
		method: "POST",
		headers: { "content-type": "text/plain" },
	});
	expect(r.status).toBe(200);
	expect(r.headers.get("content-type")).toMatch(/^text\/plain/);
	expect(await r.text()).toBe("sample+value");
	for (const q of ["", "%0A", "a&validationToken=b"])
		expect(
			(await fetch(url + "?validationToken=" + q, { method: "POST" })).status,
		).toBe(400);
});
test("body limit, batch limit, rich and invalid envelopes", async () => {
	for (const body of [
		{},
		{ value: [] },
		{ value: Array(51).fill({}) },
		{ value: [{}], validationTokens: [] },
	])
		expect((await post(body)).status).toBe(400);
	expect((await post({ value: ["x".repeat(110000)] })).status).toBe(413);
	expect(jobs.length).toBe(0);
});
test.each([
	"unknown",
	"missing",
	"wrong",
	"tenant",
	"mailbox",
	"path",
	"resourceData",
	"type",
	"rich",
	"lifecycle",
])("reject %s without job", async (kind) => {
	const a = await setup(),
		n = a.notify();
	const invalid: Record<string, object> = {
		unknown: { subscriptionId: randomUUID() },
		missing: { clientState: undefined },
		wrong: { clientState: randomUUID() },
		tenant: { tenantId: randomUUID() },
		mailbox: { resource: "users/other/events/shared" },
		path: { resource: n.resource + "/extra" },
		resourceData: { resourceData: { id: "other" } },
		type: { changeType: "invalid" },
		rich: { encryptedContent: {} },
		lifecycle: { lifecycleEvent: "missed" },
	};
	expect((await post({ value: [{ ...n, ...invalid[kind] }] })).status).toBe(
		202,
	);
	expect(jobs.length).toBe(0);
});
test("mixed batch, same ID across organizations, no cross-access or plaintext", async () => {
	const a = await setup(),
		b = await setup();
	await a.reserve();
	await b.reserve();
	const first = a.notify({ id: "same" }),
		second = b.notify({ id: "same" });
	const r = await post({
		value: [
			first,
			{ ...first, resource: second.resource },
			null,
			{ ...second, clientState: first.clientState },
			second,
		],
	});
	expect(r.status).toBe(202);
	expect(await r.text()).toBe("");
	expect(jobs.length).toBe(2);
	const rows = await Promise.all(jobs.map(read));
	for (const org of [a, b]) {
		const row = rows.find((j) => j.tenant_id === org.t.id)!;
		expect(row.payload).toEqual({});
		expect(row.notification_id).toBeNull();
		expect(
			JSON.stringify([row, org.s]).includes(org.notify().clientState),
		).toBe(false);
		getEvent.mockClear();
		await processJob(row.id);
		expect(getEvent.mock.calls.length).toBe(1);
		expect(
			getEvent.mock.calls[0][0] === org.directory &&
				getEvent.mock.calls[0][1] === org.mailbox,
		).toBe(true);
		expect(await org.audits()).toBe(1);
		if (org === a) expect(await b.audits()).toBe(0);
	}
});
test("pending persistence failure returns 503, queue outage preserves receipt", async () => {
	const a = await setup();
	jest
		.spyOn(prisma.webhookJob, "createMany")
		.mockRejectedValueOnce(new Error("offline"));
	expect((await post({ value: [a.notify()] })).status).toBe(503);
	jest.spyOn(queue, "enqueue").mockRejectedValueOnce(new Error("offline"));
	expect((await post({ value: [a.notify()] })).status).toBe(202);
	expect(
		await prisma.webhookJob.count({
			where: { binding_id: a.s.id, change_type: "updated", status: "pending" },
		}),
	).toBe(1);
	jest.restoreAllMocks();
});
test.each([
	"expiry",
	"disable",
	"disconnect",
	"reconnect",
	"mailbox",
	"ownership",
	"staff",
	"tenant",
])("reject %s at receipt and execution", async (mode) => {
	const a = await setup(),
		id = await a.send();
	const where = { id: a.t.id };
	if (mode === "expiry" || mode === "disable")
		await prisma.graphSubscription.update({
			where: { id: a.s.id },
			data:
				mode === "expiry" ? { expires_at: new Date(0) } : { state: "retired" },
		});
	if (mode === "disconnect" || mode === "reconnect") {
		await prisma.tenant.update({ where, data: { m365_tenant_id: null } });
		if (mode === "reconnect")
			await prisma.tenant.update({
				where,
				data: { m365_tenant_id: a.directory },
			});
	}
	if (mode === "tenant")
		await prisma.tenant.update({ where, data: { status: "disabled" } });
	if (mode === "mailbox" || mode === "ownership" || mode === "staff")
		await prisma.salesperson.update({
			where: { id: a.staff },
			data:
				mode === "ownership"
					? { tenant_id: (await setup()).t.id }
					: mode === "staff"
						? { active: false }
						: { graph_user_id: randomUUID() },
		});
	getEvent.mockClear();
	await processJob(id);
	expect((await read(id)).status).toBe("failed");
	expect(getEvent).not.toHaveBeenCalled();
	await post({ value: [a.notify()] });
	expect(jobs.length).toBe(1);
});
test("database forbids forged job payload and wrong tenant", async () => {
	const a = await setup(),
		b = await setup(),
		id = await a.send();
	for (const data of [{ payload: { tenant: b.t.id } }, { tenant_id: b.t.id }])
		await expect(
			prisma.webhookJob.update({ where: { id }, data }),
		).rejects.toThrow();
});
test("disconnect after fetch prevents all business effects", async () => {
	const a = await setup();
	await a.reserve();
	const id = await a.send();
	getEvent.mockImplementationOnce(async () => {
		await prisma.tenant.update({
			where: { id: a.t.id },
			data: { m365_tenant_id: null },
		});
		return event("shared");
	});
	await processJob(id);
	expect(await a.audits()).toBe(0);
	expect((await read(id)).status).toBe("failed");
});
test("parallel replay, ID-less changes and stale deletion use current state", async () => {
	const a = await setup();
	const b = await a.reserve();
	const n = a.notify({ id: randomUUID() });
	await Promise.all([post({ value: [n] }), post({ value: [n] })]);
	expect(jobs.length).toBe(1);
	getEvent.mockClear();
	await Promise.all([processJob(jobs[0]), processJob(jobs[0])]);
	expect(getEvent).toHaveBeenCalledTimes(1);
	await processJob(await a.send({ changeType: "deleted" }));
	expect(await a.audits()).toBe(1);
	getEvent.mockRejectedValueOnce(new GraphFailure(404));
	await processJob(await a.send());
	await processJob(await a.send());
	expect(await a.audits()).toBe(2);
	expect(
		(await prisma.booking.findUniqueOrThrow({ where: { id: b.id } })).status,
	).toBe("confirmed");
});
test("parallel same-resource reads serialize; retry sees later state", async () => {
	const a = await setup(),
		one = await a.send(),
		two = await a.send();
	let release!: () => void, seen!: () => void;
	const wait = new Promise<void>((r) => {
			release = r;
		}),
		started = new Promise<void>((r) => {
			seen = r;
		});
	getEvent.mockImplementationOnce(async () => {
		seen();
		await wait;
		return event("shared");
	});
	const first = processJob(one);
	await started;
	try {
		await processJob(two);
		expect((await read(two)).status).toBe("pending");
	} finally {
		release();
	}
	await first;
	await processJob(two);
	expect((await read(two)).status).toBe("done");
});
test.each([429, 503, 403])("Graph %i retry policy", async (status) => {
	const a = await setup(),
		id = await a.send();
	getEvent.mockRejectedValueOnce(new GraphFailure(status, 2));
	await processJob(id);
	const row = await read(id);
	expect(row.status).toBe(status === 403 ? "failed" : "pending");
	if (status === 403) return;
	expect(+row.next_run_at_utc! > Date.now()).toBe(true);
	await processJob(id);
	expect((await read(id)).attempts).toBe(1);
	await prisma.webhookJob.update({
		where: { id },
		data: { next_run_at_utc: new Date(0) },
	});
	await processJob(id);
	expect((await read(id)).status).toBe("done");
});
test("stale process recovered and retry exhausted", async () => {
	const a = await setup(),
		id = await a.send();
	await prisma.webhookJob.update({
		where: { id },
		data: {
			status: "processing",
			attempts: 4,
			processing_started_at_utc: new Date(0),
		},
	});
	await worker.enqueueDueJobs();
	getEvent.mockRejectedValueOnce(new GraphFailure(503));
	await processJob(id);
	expect((await read(id)).status).toBe("failed");
	expect((await read(id)).attempts).toBe(5);
});
test("renewal failure, retry, expiry, secret rotation, stop", async () => {
	const a = await setup();
	const old = a.notify();
	await prisma.graphSubscription.update({
		where: { id: a.s.id },
		data: { expires_at: new Date(Date.now() + 120000) },
	});
	a.renewSubscription.mockRejectedValueOnce(new GraphFailure(503));
	await expect(a.subscriptions.sync(a.staff)).rejects.toThrow();
	expect((await a.current()).failures).toBe(1);
	await prisma.graphSubscription.update({
		where: { id: a.s.id },
		data: { retry_at: new Date(0) },
	});
	await a.subscriptions.sync(a.staff);
	expect((await a.current()).secret_hash === a.s.secret_hash).toBe(true);
	await prisma.graphSubscription.update({
		where: { id: a.s.id },
		data: { expires_at: new Date(0) },
	});
	await a.subscriptions.sync(a.staff);
	const fresh = await a.current();
	expect(fresh.secret_hash !== a.s.secret_hash).toBe(true);
	await post({ value: [old] });
	expect(jobs.length).toBe(0);
	await a.subscriptions.stop(fresh.id);
	expect(await binding(fresh.subscription_id)).toBeNull();
	expect(a.removeSubscription).toHaveBeenCalledTimes(1);
	await a.subscriptions.sync(a.staff);
	expect((await a.current()).state).toBe("retired");
});
test("missed, reauthorization and removal", async () => {
	const a = await setup();
	await a.reserve();
	for (const lifecycleEvent of [
		"missed",
		"reauthorizationRequired",
		"subscriptionRemoved",
	]) {
		const id = await a.send({
			changeType: undefined,
			lifecycleEvent,
			resource: undefined,
		});
		await processJob(id);
		expect((await read(id)).status).toBe("done");
		if (lifecycleEvent === "missed") {
			const pending = await prisma.webhookJob.findFirstOrThrow({
				where: { binding_id: a.s.id, resource_id: "outside" },
			});
			await processJob(pending.id);
			expect(await a.audits()).toBe(1);
		} else if (lifecycleEvent === "reauthorizationRequired")
			expect((await a.current()).retry_at).toBeTruthy();
	}
	expect((await a.current()).state).toBe("retired");
});

test("parallel re-provision claims once and bounds authorization failure", async () => {
	const a = await setup();
	await prisma.graphSubscription.update({
		where: { id: a.s.id },
		data: { state: "retired" },
	});
	const createSubscription = jest.fn(async () => {
		throw new GraphFailure(403);
	});
	Object.assign(a.subscriptions, { graph: { createSubscription } });
	const results = await Promise.allSettled([
		a.subscriptions.sync(a.staff),
		a.subscriptions.sync(a.staff),
	]);
	expect(results.filter((r) => r.status === "rejected").length).toBe(1);
	await a.subscriptions.sync(a.staff);
	expect(createSubscription).toHaveBeenCalledTimes(1);
	const person = await prisma.salesperson.findUniqueOrThrow({
		where: { id: a.staff },
	});
	expect(person.provision_error).toBe("authorization");
	expect(person.provision_failures).toBe(5);
});
