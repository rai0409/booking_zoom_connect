import { randomUUID } from "node:crypto";
import { INestApplication, Module, ValidationPipe } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { config } from "../src/config";
import { prisma } from "../src/prisma";
import { PublicController } from "../src/public.controller";
import { BookingService } from "../src/services/booking.service";
import { signBookingToken } from "../src/utils/jwt";

const service = new BookingService();
@Module({
	controllers: [PublicController],
	providers: [{ provide: BookingService, useValue: service }],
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
			public_timezone:"UTC", public_business_hours:{slot_minutes:30,max_days_ahead:30,weekly:{sat:{open:"09:00",close:"18:00"},sun:{open:"09:00",close:"18:00"}}}, public_booking_enabled: true,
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
			public_timezone:"UTC", public_business_hours:{slot_minutes:30,max_days_ahead:30,weekly:{sat:{open:"09:00",close:"18:00"},sun:{open:"09:00",close:"18:00"}}}, public_booking_enabled: true,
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
	const start = new Date().setUTCHours(9 + (++sequence % 8) + 24 * (4 + Math.floor(sequence/8)),0,0,0);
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

test("public confirmation requires the matching mailbox ticket and tenant", async () => {
	const { id, token } = await pending();
	expect((await post("confirm", { booking_id: id })).status).toBe(400);
	expect((await post("confirm-by-id", { booking_id: id })).status).toBe(404);
	expect((await post("confirm", { token }, "k", slug + "-other")).status).toBe(
		403,
	);
	expect(
		(await prisma.booking.findUniqueOrThrow({ where: { id } })).status,
	).toBe("pending_verify");
});

test("overlapping HTTP confirmations wait on the row, commit one receipt and send one confirmation", async () => {
	const { id, token } = await pending();
	const mailCount = inbox.length;
	const key = randomUUID();
	let requests!: Promise<Awaited<ReturnType<typeof post>>[]>;
	await prisma.$transaction(async (tx) => {
		await tx.$queryRaw`SELECT id FROM bookings WHERE id=${id}::uuid FOR UPDATE`;
		requests = Promise.all([
			post("confirm", { token }, key),
			post("confirm", { token }, key),
		]);
		for (let n = 0; n < 100; n++) {
			const [wait] = await tx.$queryRaw<
				{ count: number }[]
			>`SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'`;
			if (wait.count >= 2) return;
			await new Promise((resolve) => setTimeout(resolve, 15));
			await tx.$executeRaw`SELECT pg_stat_clear_snapshot()`;
		}
		throw new Error("Database lock overlap was not observed");
	});
	expect((await requests).map((r) => r.status)).toEqual([201, 201]);
	expect(
		await prisma.idempotencyKey.count({
			where: { booking_id: id, scope: "confirm" },
		}),
	).toBe(1);
	expect(await prisma.hold.count({ where: { booking_id: id } })).toBe(0);
	expect(inbox.length - mailCount).toBe(1);
	expect((await post("confirm", { token })).status).toBe(409);
});

test("old links authorize mailbox delivery only and terminal history survives a new hold", async () => {
	const { id, token, input } = await pending();
	expect((await post("confirm", { token })).status).toBe(201);
	const legacy = signBookingToken({
		booking_id: id,
		tenant_id: tenantId,
		purpose: "cancel",
		exp: Math.floor(Date.now() / 1000) + 600,
		jti: randomUUID(),
	});
	const cancel = "bookings/" + id + "/cancel";
	expect((await post(cancel, { token: legacy })).status).toBe(403);
	const before = inbox.length;
	expect(
		(await post("auth/recover", { token: legacy }, "k", slug + "-other")).data,
	).toEqual({ status: "accepted" });
	expect(inbox.length).toBe(before);
	expect((await post("auth/recover", { token: legacy })).data).toEqual({
		status: "accepted",
	});
	expect(inbox.length).toBe(before + 1);
	expect(inbox[inbox.length - 1]?.to).toBe(input.customer.email);
	const line = inbox[inbox.length - 1]?.body
		.split("\n")
		.find((row) => row.startsWith("取消: "));
	if (!line) throw new Error("Mailbox recovery link missing");
	const replacement = new URL(line.slice(4)).searchParams.get("token");
	expect((await post(cancel, { token: replacement })).status).toBe(201);
	expect((await post("confirm", { token })).status).toBe(403);
	const next = await post("holds", input);
	expect(next.status).toBe(201);
	expect(next.data.id).not.toBe(id);
	expect(
		(await prisma.booking.findUniqueOrThrow({ where: { id } })).status,
	).toBe("canceled");
});

test("receipt collisions roll back and a fresh request succeeds", async () => {
	const a = await pending(),
		b = await pending(),
		key = randomUUID();
	expect((await post("confirm", { token: a.token }, key)).status).toBe(201);
	expect((await post("confirm", { token: b.token }, key)).status).toBe(409);
	expect(
		(await prisma.booking.findUniqueOrThrow({ where: { id: b.id } })).status,
	).toBe("pending_verify");
	expect((await post("confirm", { token: b.token })).status).toBe(201);
});

test("expired hold cannot commit a confirmation or leave a receipt", async () => {
	const { id, token } = await pending();
	await prisma.hold.update({
		where: { booking_id: id },
		data: { expires_at_utc: new Date(Date.now() - 1000) },
	});
	await Promise.all([post("confirm", { token }), service.expireHolds()]);
	expect(
		(await prisma.booking.findUniqueOrThrow({ where: { id } })).status,
	).toBe("expired");
	expect(
		await prisma.idempotencyKey.count({
			where: { booking_id: id, scope: "confirm" },
		}),
	).toBe(0);
});

test("replay of a moved reservation binds the requested times and action", async () => {
	const { id, token } = await pending(),
		key = randomUUID();
	const conf = await post("confirm", { token }, key);
	expect(conf.status).toBe(201);
	const moveToken = new URL(conf.data.reschedule_url).searchParams.get("token");
	const cancelToken = new URL(conf.data.cancel_url).searchParams.get("token");
	const start = new Date().setUTCHours(14*24+10,0,0,0);
	const payload = {
		token: moveToken,
		new_start_at: new Date(start).toISOString(),
		new_end_at: new Date(start + 1800000).toISOString(),
	};
	const path = "bookings/" + id + "/reschedule";
	const moved = await post(path, payload, key);
	expect(moved.status).toBe(201);
	expect((await post(path, payload, key)).data).toEqual(moved.data);
	expect(
		(
			await post(
				path,
				{ ...payload, new_end_at: new Date(start + 3600000).toISOString() },
				key,
			)
		).status,
	).toBe(409);
	expect(
		(
			await prisma.booking.findUniqueOrThrow({ where: { id } })
		).end_at_utc.toISOString(),
	).toBe(payload.new_end_at);
	expect(
		await prisma.trackingEvent.count({
			where: { booking_id: id, type: "booking.rescheduled" },
		}),
	).toBe(1);
	expect(
		(await post(path, { ...payload, token: cancelToken }, key)).status,
	).toBe(403);
	const attempts = await Promise.all([
		post("confirm", { token }, key),
		post("bookings/" + id + "/cancel", { token: cancelToken }, key),
	]);
	expect([201, 403]).toContain(attempts[0].status);
	expect(attempts[1].status).toBe(201);
	expect(
		(await prisma.booking.findUniqueOrThrow({ where: { id } })).status,
	).toBe("canceled");
});

test("legacy receipt without an authorization binding is never replayed", async () => {
	const { id, token } = await pending(),
		key = randomUUID();
	await prisma.idempotencyKey.create({
		data: { tenant_id: tenantId, scope: "confirm", key },
	});
	expect((await post("confirm", { token }, key)).status).toBe(409);
	expect(
		(await prisma.booking.findUniqueOrThrow({ where: { id } }))
			.email_verified_at,
	).toBeNull();
	expect((await post("confirm", { token })).status).toBe(201);
});

test("both foreign keys enforce booking tenant ownership", async () => {
	const { id } = await pending();
	const other = await prisma.tenant.findUniqueOrThrow({
		where: { slug: slug + "-other" },
	});
	const customer = await prisma.customer.create({
		data: { tenant_id: other.id, email: "elsewhere@example.invalid" },
	});
	const seller = await prisma.salesperson.create({
		data: {
			tenant_id: other.id,
			display_name: "test",
			graph_user_id: "other",
			timezone: "UTC",
		},
	});
	for (const data of [
		{ customer_id: customer.id },
		{ salesperson_id: seller.id },
	]) {
		await expect(
			prisma.booking.update({ where: { id }, data }),
		).rejects.toMatchObject({ code: "P2003" });
	}
	expect(
		(await prisma.booking.findUniqueOrThrow({ where: { id } })).tenant_id,
	).toBe(tenantId);
});

test("failed receipt insert rolls back confirmation, hold deletion and mail; a retry commits", async () => {
	const { id, token } = await pending(),
		key = randomUUID();
	const before = inbox.length;
	// Fault injection affects only this random synthetic request in the test database.
	const constraint = "qa_receipt_" + key.replace(/-/g, "");
	await prisma.$executeRawUnsafe(
		`ALTER TABLE idempotency_keys ADD CONSTRAINT "${constraint}" CHECK (key <> '${key}')`,
	);
	try {
		expect((await post("confirm", { token }, key)).status).toBe(500);
		expect(
			(await prisma.booking.findUniqueOrThrow({ where: { id } })).status,
		).toBe("pending_verify");
		expect(await prisma.hold.count({ where: { booking_id: id } })).toBe(1);
		expect(
			await prisma.idempotencyKey.count({
				where: { booking_id: id, scope: "confirm" },
			}),
		).toBe(0);
		expect(inbox.length).toBe(before);
	} finally {
		await prisma.$executeRawUnsafe(
			`ALTER TABLE idempotency_keys DROP CONSTRAINT "${constraint}"`,
		);
	}
	expect((await post("confirm", { token }, key)).status).toBe(201);
});

test("pending legacy booking gets a current-generation verification email", async () => {
	const { id } = await pending();
	await prisma.booking.update({
		where: { id },
		data: { verify_token_jti: null },
	});
	const legacy = signBookingToken({
		booking_id: id,
		tenant_id: tenantId,
		purpose: "verify",
		exp: Math.floor(Date.now() / 1000) + 600,
		jti: randomUUID(),
	});
	expect((await post("confirm", { token: legacy })).status).toBe(403);
	expect((await post("auth/recover", { token: legacy })).data).toEqual({
		status: "accepted",
	});
	const url = inbox[inbox.length - 1].body.match(/https?:\/\/\S+/)?.[0];
	if (!url) throw new Error("Recovery verification mail missing");
	expect(
		(await post("confirm", { token: new URL(url).searchParams.get("token") }))
			.status,
	).toBe(201);
});

test("one key can be reused by a separately authorized tenant without reading the first receipt", async () => {
	const { token } = await pending(),
		key = randomUUID(),
		other = slug + "-other";
	expect((await post("confirm", { token }, key)).status).toBe(201);
	const tenant = await prisma.tenant.update({
		where: { slug: other },
		data: { m365_tenant_id: "fixture" },
	});
	await prisma.salesperson.create({
		data: {
			tenant_id: tenant.id,
			graph_user_id: "separate",
			display_name: "Fixture",
			timezone: "UTC",
		},
	});
	const start = new Date().setUTCHours(82,0,0,0);
	const hold = await post(
		"holds",
		{
			start_at: new Date(start).toISOString(),
			end_at: new Date(start + 1800000).toISOString(),
			customer: { email: "separate@example.invalid" },
		},
		key,
		other,
	);
	expect(hold.status).toBe(201);
	await post("auth/verify-email", { booking_id: hold.data.id }, key, other);
	const link = inbox[inbox.length - 1].body.match(/https?:\/\/\S+/)?.[0];
	if (!link) throw new Error("Second tenant mail missing");
	expect((await post("confirm", { token }, key, other)).status).toBe(403);
	expect(
		(
			await post(
				"confirm",
				{ token: new URL(link).searchParams.get("token") },
				key,
				other,
			)
		).data.booking_id,
	).toBe(hold.data.id);
	expect(
		await prisma.idempotencyKey.count({ where: { key, scope: "confirm" } }),
	).toBe(2);
});

test("expiry committed while confirmation waits for its row lock prevents late confirmation", async () => {
	const { id, token } = await pending();
	let request!: ReturnType<typeof post>;
	await prisma.$transaction(async (tx) => {
		await tx.$queryRaw`SELECT id FROM bookings WHERE id=${id}::uuid FOR UPDATE`;
		request = post("confirm", { token });
		for (let i = 0; i < 100; i++) {
			const [row] = await tx.$queryRaw<
				{ waiting: boolean }[]
			>`SELECT EXISTS(SELECT FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock') AS waiting`;
			if (row.waiting) {
				await tx.hold.update({
					where: { booking_id: id },
					data: { expires_at_utc: new Date(Date.now() - 1) },
				});
				return;
			}
			await new Promise((resolve) => setTimeout(resolve, 15));
			await tx.$executeRaw`SELECT pg_stat_clear_snapshot()`;
		}
		throw new Error("Confirmation did not reach the locked row");
	});
	expect((await request).status).toBe(403);
	expect(
		(await prisma.booking.findUniqueOrThrow({ where: { id } }))
			.email_verified_at,
	).toBeNull();
	expect(
		await prisma.idempotencyKey.count({
			where: { booking_id: id, scope: "confirm" },
		}),
	).toBe(0);
});

test("old signing key recovers a reused ID only into the current owner's mailbox during rotation", async () => {
	const { id, token } = await pending();
	expect((await post("confirm", { token })).status).toBe(201);
	const owner = await prisma.customer.create({
		data: { tenant_id: tenantId, email: "new-owner@example.invalid" },
	});
	await prisma.booking.update({
		where: { id },
		data: { customer_id: owner.id },
	});
	const originalPrevious = config.security.previous,
		originalUntil = config.security.until;
	const previous = randomUUID();
	const claims = {
		booking_id: id,
		tenant_id: tenantId,
		purpose: "cancel" as const,
		jti: randomUUID(),
		exp: Math.floor(Date.now() / 1000) + 300,
	};
	const legacy = signBookingToken(claims, {
		secret: previous,
		previous: undefined,
		until: 0,
	});
	const before = inbox.length;
	try {
		Object.assign(config.security, { previous, until: Date.now() + 60000 });
		expect((await post("auth/recover", { token: legacy })).data).toEqual({
			status: "accepted",
		});
		expect(inbox.length).toBe(before + 1);
		expect(inbox[inbox.length - 1].to).toBe(owner.email);
		const replacement = inbox[inbox.length - 1].body.match(/取消: (\S+)/)?.[1];
		if (!replacement) throw new Error("Missing replacement mail");
		config.security.until = Date.now() - 1;
		expect((await post("auth/recover", { token: legacy })).data).toEqual({
			status: "accepted",
		});
		expect(inbox.length).toBe(before + 1);
		const path = "bookings/" + id + "/cancel";
		const wrongGeneration = signBookingToken({
			...claims,
			generation: randomUUID(),
		});
		expect((await post(path, { token: wrongGeneration })).status).toBe(403);
		expect(
			(await prisma.booking.findUniqueOrThrow({ where: { id } })).status,
		).toBe("confirmed");
		expect(
			(
				await post(path, {
					token: new URL(replacement).searchParams.get("token"),
				})
			).status,
		).toBe(201);
	} finally {
		Object.assign(config.security, {
			previous: originalPrevious,
			until: originalUntil,
		});
	}
});

test.each(["GET", "HEAD"])("%s preview leaves the ticket, hold, receipts and mailbox untouched", async method => {
  const {id,token}=await pending();
  const before=await prisma.booking.findUniqueOrThrow({where:{id},include:{hold:true}});
  const receipts=await prisma.idempotencyKey.count({where:{booking_id:id}});
  const mails=inbox.length;
  for(let i=0;i<2;i++){
    const response=await fetch(origin+"/v1/public/"+slug+"/link-preview?action=confirm",{
      method,headers:{Authorization:"Bearer "+token,Purpose:"prefetch"}
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    if(method==="GET"){
      const data=await response.json();
      expect(Object.keys(data).sort()).toEqual(["mode","start","state"]);
      expect(data.state).toBe("ready");
    } else expect(await response.text()).toBe("");
  }
  const after=await prisma.booking.findUniqueOrThrow({where:{id},include:{hold:true}});
  expect(JSON.stringify(before)===JSON.stringify(after)).toBe(true);
  expect(await prisma.idempotencyKey.count({where:{booking_id:id}})).toBe(receipts);
  expect(inbox.length).toBe(mails);
});

test("link preview discloses no booking details for a different tenant, purpose or generation",async()=>{
  const {id,token}=await pending();
  const wrong=signBookingToken({tenant_id:tenantId,booking_id:id,generation:randomUUID(),purpose:"verify",jti:randomUUID(),exp:Math.floor(Date.now()/1000)+300});
  for(const [organization,action,ticket] of [[slug+"-other","confirm",token],[slug,"cancel",token],[slug,"confirm",wrong]]){
    const response=await fetch(origin+"/v1/public/"+organization+"/link-preview?action="+action+"&id="+id,{headers:{Authorization:"Bearer "+ticket}});
    expect(await response.json()).toEqual({state:"invalid"});
  }
});

test("concurrent explicit recovery retries accept one dispatch to the registered mailbox", async()=>{
  const {id,token}=await pending();
  await post("confirm",{token});
  const legacy=signBookingToken({tenant_id:tenantId,booking_id:id,purpose:"cancel",jti:randomUUID(),exp:Math.floor(Date.now()/1000)+300});
  const count=inbox.length, key=randomUUID();
  const replies=await Promise.all([post("auth/recover",{token:legacy},key),post("auth/recover",{token:legacy},key)]);
  for(const response of replies) expect(response.data).toEqual({status:"accepted"});
  expect(inbox.length-count).toBe(1);
  expect(await prisma.idempotencyKey.count({where:{booking_id:id,scope:"recover"}})).toBe(1);
});

test("a valid read preview cannot authorize a later POST after the hold expires",async()=>{
  const {id,token}=await pending();
  const res=await fetch(origin+"/v1/public/"+slug+"/link-preview?action=confirm",{headers:{Authorization:"Bearer "+token}});
  expect((await res.json()).state).toBe("ready");
  await prisma.hold.update({where:{booking_id:id},data:{expires_at_utc:new Date(Date.now()-1000)}});
  const mails=inbox.length;
  expect((await post("confirm",{token})).status).toBe(403);
  expect((await prisma.booking.findUniqueOrThrow({where:{id}})).email_verified_at).toBeNull();
  expect(await prisma.idempotencyKey.count({where:{booking_id:id,scope:"confirm"}})).toBe(0);
  expect(inbox.length).toBe(mails);
});
