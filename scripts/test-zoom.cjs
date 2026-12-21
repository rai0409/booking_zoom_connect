const assert = require("node:assert/strict");
const { fork } = require("node:child_process");
const { once } = require("node:events");
const { createServer } = require("node:http");
const { randomUUID, createHmac } = require("node:crypto");
const env = process.env;
const url = new URL(env.DATABASE_URL);
assert(
	url.hostname === "localhost" &&
		require("./test-socket.cjs")(url) &&
		env.NODE_ENV === "test" &&
		env.ZOOM_MOCK === "true" &&
		env.GRAPH_MOCK === "true",
);
const { hash, secret } = require("../apps/api/dist/customer-auth");
const { prisma: db } = require("../apps/api/dist/prisma");
const { refresh, rekey } = require("../apps/api/dist/zoom");
const {
	recordRevocationEvidence,
} = require("../apps/api/dist/zoom-operations");
const { open } = require("../apps/api/dist/zoom-vault");
const { createApi } = require("../apps/api/dist/server");
const origin = "http://127.0.0.1:18304";
const api = (p) => "http://127.0.0.1:" + p + "/v1/customer/zoom";
const children = [];
let stage = "init",
	mock,
	fail = false,
	fault,
	hold,
	token;
async function child() {
	const a = await createApi();
	await a.listen(0, "127.0.0.1");
	process.on("message", async (args) => {
		try {
			if (args[0] === "sweep")
				return process.send(
					await require("../apps/api/dist/zoom-recovery.worker").sweepZoomLeases(),
				);
			await refresh(...args);
			process.send(true);
		} catch {
			process.send(false);
		}
	});
	process.send(a.getHttpServer().address().port);
}
async function worker() {
	const c = fork(__filename, ["child"], { silent: true });
	children.push(c);
	const [port] = await once(c, "message");
	return {
		port,
		kill: (s) => c.kill(s),
		call(...args) {
			const pending = once(c, "message");
			c.send(args);
			return pending.then(([ok]) => ok);
		},
	};
}
async function seed() {
	const { id: tenant } = await db.tenant.create({
		data: { name: "fixture", slug: randomUUID(), status: "active" },
	});
	const ids = [];
	for (const role of ["OWNER", "MEMBER"]) {
		const { id: staff } = await db.salesperson.create({
			data: {
				tenant_id: tenant,
				display_name: role,
				graph_user_id: randomUUID(),
				timezone: "Asia/Tokyo",
			},
		});
		const { id: userId } = await db.user.create({
			data: {
				issuer: env.OIDC_ISSUER,
				sub: randomUUID(),
				email: "test@example.invalid",
			},
		});
		await db.membership.create({ data: { tenantId: tenant, userId, role } });
		const cookie = secret(),
			expires = new Date(Date.now() + 600000);
		await db.customerSession.create({
			data: {
				tenantId: tenant,
				userId,
				digest: hash(cookie),
				idle: expires,
				expires,
			},
		});
		ids.push({ tenant, staff, userId, cookie });
	}
	return ids;
}
async function main() {
	const confidential = process.argv[2] === "confidential";
	const clientId = randomUUID(),
		clientSecret = secret();
	const basic =
		"Basic " + Buffer.from(clientId + ":" + clientSecret).toString("base64");
	Object.assign(env, {
		APP_URL: origin,
		OIDC_ISSUER: "https://issuer.invalid",
		ZOOM_VERSION: "1",
		ZOOM_TEST_KEY_1: secret(),
		ZOOM_TEST_KEY_2: secret(),
		ZOOM_EVENT_SECRET: secret(),
		...(confidential
			? {
					ZOOM_OAUTH_MODE: "confidential",
					ZOOM_OAUTH_CLIENT_ID: clientId,
					ZOOM_OAUTH_CLIENT_SECRET: clientSecret,
				}
			: { ZOOM_OAUTH_MODE: "public", ZOOM_PUBLIC_ID: clientId }),
	});
	const { fixture, redirect } = await import(
		"../docs/commercialization/execution/fixtures/t09/zoom-mock.mjs"
	);
	const m = fixture();
	const run = randomUUID();
	let pauseExchange,
		host = "A1",
		attempts = 0,
		duplicates = 0;
	const seenRefresh = new Set();
	mock = createServer(async (req, res) => {
		try {
			let b = "";
			for await (const piece of req) b += piece;
			const x = Object.fromEntries(new URLSearchParams(b));
			let r;
			if (req.url.startsWith("/oauth/")) {
				assert(
					!req.url.includes(clientSecret) &&
						!b.includes(clientSecret) &&
						!("client_secret" in x),
				);
				if (req.method === "POST") {
					assert(
						req.headers["content-type"].startsWith(
							"application/x-www-form-urlencoded",
						),
					);
					assert(
						confidential
							? req.headers.authorization === basic &&
									!("client_id" in x) &&
									!("code_verifier" in x)
							: !req.headers.authorization && x.client_id === clientId,
					);
					if (x.grant_type === "authorization_code" && !confidential)
						assert(x.code_verifier);
				} else assert(!req.headers.authorization);
			}
			if (req.url.startsWith("/oauth/authorize?")) {
				const q = Object.fromEntries(new URL(req.url, origin).searchParams);
				assert(
					q.client_id === clientId &&
						!q.client_secret &&
						!q.code_verifier &&
						(confidential
							? !("code_challenge" in q || "code_challenge_method" in q)
							: q.code_challenge && q.code_challenge_method === "S256") &&
						q.redirect_uri === origin + "/manage/api/zoom-return",
				);
				r = m.consent(host, q.state, { proof: q.code_challenge });
			} else if (req.url === "/v2/users/me")
				r = m.me(req.headers.authorization.slice(7));
			else if (req.url === "/oauth/revoke") {
				r = m.revoke(x.token, fail);
				if (r.status === 200) r = { status: "success" };
			} else if (x.grant_type === "refresh_token") {
				attempts++;
				if (seenRefresh.has(hash(x.refresh_token))) duplicates++;
				seenRefresh.add(hash(x.refresh_token));
				r = await m.rotate(x.refresh_token, { fault, afterIssue: hold });
			} else {
				assert.equal(x.redirect_uri, origin + "/manage/api/zoom-return");
				r = m.exchange({
					code: x.code,
					uri: redirect,
					verifier: x.code_verifier,
				});
				await pauseExchange?.();
			}
			if (r.id) {
				r.id += run;
				r.account_id += run;
			}
			if (r.access_token) token = r.access_token;
			res.writeHead(typeof r.status === "number" ? r.status : 200, {
				"content-type": "application/json",
			});
			res.end(JSON.stringify(r));
		} catch {
			res.destroy();
		}
	});
	await new Promise((resolve) => mock.listen(18529, "127.0.0.1", resolve));
	stage = "workers";
	const a = await worker(),
		b = await worker();
	const [o, p] = await seed(),
		[other, q] = await seed();
	const headers = (u) => ({
		cookie: "booking-session=" + u.cookie,
		origin,
		"x-manage": "1",
		"content-type": "application/json",
	});
	async function post(u, op, target = p, more = {}, expected = 201) {
		const r = await fetch(api(a.port), {
			method: "POST",
			headers: headers(u),
			body: JSON.stringify({ ...target, cookie: undefined, op, ...more }),
		});
		assert.equal(r.status, expected, op + " " + r.status);
		return r.json();
	}
	async function start(u = p) {
		const { url } = await post(u, "start", u);
		return (await fetch(url)).json();
	}
	async function callback(data, u = p, ok = true) {
		const r = await fetch(
			api(b.port) + "-return?" + new URLSearchParams(data),
			{ headers: headers(u), redirect: "manual" },
		);
		assert.equal(r.status, 303);
		assert.equal(
			r.headers.get("location"),
			ok ? "/manage" : "/manage?error=zoom",
		);
	}
	const row = (u = p) =>
		db.zoomConnection.findFirstOrThrow({
			where: { staff: u.staff },
			include: { credential: true },
		});
	async function activate(owner = o, u = p) {
		await post(owner, "activate", u, { generation: (await row(u)).generation });
		assert.equal((await row(u)).status, "CONNECTED");
	}
	async function resolvePending(owner = o, u = p) {
		const r = await row(u);
		assert.equal(r.status, "REVOKE_PENDING");
		assert.equal(r.credential, null);
		const ref = { generation: r.generation, connectionId: r.id };
		const proof = {
			...ref,
			tenant: r.tenant,
			staff: r.staff,
			confirmedAt: new Date(),
			receiptSha256: secret(),
			result: "ALL_GRANTS_REVOKED",
		};
		await post(
			owner,
			"confirmRevocation",
			u,
			{ ...ref, evidenceId: randomUUID() },
			403,
		);
		for (const change of [
			{ generation: r.generation - 1 },
			{ staff: owner.staff },
			{ confirmedAt: new Date(0) },
			{ receiptSha256: "unverified" },
			{ result: "unknown" },
		])
			await assert.rejects(recordRevocationEvidence({ ...proof, ...change }));
		const evidenceId = await recordRevocationEvidence(proof);
		const confirm = { ...ref, evidenceId };
		assert.equal((await post(owner, "status", u)).evidenceId, evidenceId);
		for (const change of [
			{ generation: r.generation - 1 },
			{ connectionId: randomUUID() },
			{ staff: owner.staff },
			{ evidenceId: randomUUID() },
		])
			await post(owner, "confirmRevocation", u, { ...confirm, ...change }, 403);
		await post(u, "confirmRevocation", u, confirm, 403);
		await post(owner === o ? other : o, "confirmRevocation", u, confirm, 403);
		const requests = await Promise.all(
			[a, b].map((w) =>
				fetch(api(w.port), {
					method: "POST",
					headers: headers(owner),
					body: JSON.stringify({
						...confirm,
						op: "confirmRevocation",
						tenant: u.tenant,
						staff: u.staff,
					}),
				}),
			),
		);
		assert.deepEqual(requests.map((r) => r.status).sort(), [201, 403]);
		await post(owner, "confirmRevocation", u, confirm, 403);
		assert.equal((await row(u)).status, "DISCONNECTED");
		await post(u, "start", u, {}, 403);
		assert.equal(
			await db.auditLog.count({
				where: {
					target_id: r.id,
					action: "zoom_reconciled",
					meta_json: { path: ["operation"], equals: evidenceId },
				},
			}),
			1,
		);
	}
	stage = "authorization";
	await post(o, "approve", q, {}, 403);
	await post(p, "approve", p, {}, 403);
	await post(o, "approve", p, { userId: q.userId }, 403);
	await post(p, "start", o, {}, 403);
	await post(o, "approve");
	await post(o, "start", p, {}, 403);
	await post(p, "status", o, {}, 403);
	await post(q, "status", p, {}, 403);
	assert.equal((await post(p, "status")).mine, true);
	const stale = await start();
	const rev = (await row()).generation;
	await post(o, "disconnect", p, { generation: rev });
	await post(p, "start", p, {}, 403);
	await post(p, "status", p, {}, 403);
	await post(o, "approve", p, { generation: rev }, 403);
	await post(o, "approve", p, { generation: (await row()).generation });
	await callback(stale, p, false);
	const bad = await start();
	await callback({ ...bad, state: secret() }, p, false);
	await callback(bad, q, false);
	await db.zoomOAuthTransaction.update({
		where: { digest: hash(bad.state) },
		data: { expires: new Date(0) },
	});
	await callback(bad, p, false);
	for (const change of ["membership", "owner", "session"]) {
		const data = await start();
		const owner = change === "owner";
		const where = {
			tenantId_userId: {
				tenantId: p.tenant,
				userId: owner ? o.userId : p.userId,
			},
		};
		const session = { digest: hash(p.cookie) };
		if (change === "session")
			await db.customerSession.update({
				where: session,
				data: { idle: new Date(0) },
			});
		else
			await db.membership.update({
				where,
				data: owner ? { role: "ADMIN" } : { active: false },
			});
		if (change !== "session") await post(owner ? o : p, "status", p, {}, 403);
		await callback(data, p, false);
		await db.membership.update({
			where,
			data: { role: owner ? "OWNER" : "MEMBER", active: true },
		});
		await db.customerSession.update({
			where: session,
			data: { idle: new Date(Date.now() + 600000) },
		});
	}
	const oldVersion = await start();
	await db.membership.updateMany({
		where: { tenantId: p.tenant, userId: p.userId },
		data: { version: { increment: 1 } },
	});
	await post(p, "status", p, {}, 403);
	await callback(oldVersion, p, false);
	await post(o, "approve", p, { generation: (await row()).generation });
	assert.equal(m.counts().issued, 0);
	stage = "connect";
	const good = await start();
	await callback(good);
	await callback(good, p, false);
	await activate();
	const c = await row();
	assert(!JSON.stringify(c).includes(token));
	assert(!JSON.stringify(c).includes(run));
	assert.throws(() => open({ ...c, tenant: q.tenant }, c.credential));
	assert.throws(() =>
		open(c, { ...c.credential, sealed: "aaaa" + c.credential.sealed.slice(4) }),
	);
	env.ZOOM_VERSION = "2";
	const { initializeZoomKeys } = require("../apps/api/dist/zoom-vault");
	const savedMode = env.NODE_ENV;
	try {
		env.NODE_ENV = "production";
		const kms = new Map(
			["1", "2"].map((v) => [v, Buffer.from(env["ZOOM_TEST_KEY_" + v], "hex")]),
		);
		await initializeZoomKeys(async () => ({
			current: "2",
			resolve: (v) => kms.get(v),
		}));
		await rekey(c.tenant, c.id);
		assert(
			open(c, c.credential).access_token ===
				open(c, (await row()).credential).access_token,
		);
		kms.delete("1");
		assert.throws(() => open(c, c.credential));
		assert(open(c, (await row()).credential).access_token === token);
		assert.equal(
			await db.auditLog.count({
				where: { target_id: c.id, action: "zoom_rekey" },
			}),
			1,
		);
	} finally {
		env.NODE_ENV = savedMode;
	}
	assert.equal((await row()).credential.keyVersion, "2");
	host = "B1";
	await post(other, "approve", q);
	await callback(await start(q), q);
	await activate(other, q);
	host = "A1";
	const expire = () =>
		db.zoomCredential.update({
			where: { id: c.id },
			data: { expires: new Date(0) },
		});
	await expire();
	const args = [c.tenant, c.id, c.generation];
	assert.equal(await a.call(q.tenant, c.id, c.generation), false);
	stage = "race";
	hold = () => new Promise((r) => setTimeout(r, 300));
	const results = await Promise.all([a.call(...args), b.call(...args)]);
	assert(results.includes(true));
	assert.equal(m.counts().refreshed, 1);
	assert.equal((await row()).status, "CONNECTED");
	await expire();
	fault = "lost";
	assert.equal(await a.call(...args), false);
	assert.equal((await row()).status, "REAUTH_REQUIRED");
	fault = undefined;
	await callback(await start());
	await activate();
	stage = "worker crash";
	await expire();
	let issued;
	const seen = new Promise((r) => (issued = r));
	hold = async () => {
		issued();
		await new Promise((r) => setTimeout(r, 500));
	};
	const crashed = await worker();
	const previous = (await row()).generation;
	crashed.call(c.tenant, c.id, previous);
	await seen;
	crashed.kill("SIGKILL");
	await db.zoomConnection.update({
		where: { id: c.id },
		data: { lease: new Date(0) },
	});
	const recovered = await Promise.all([a.call("sweep"), b.call("sweep")]);
	assert(recovered.every(Number.isInteger));
	assert.equal(
		await db.auditLog.count({
			where: {
				target_id: c.id,
				action: "zoom_REAUTH_REQUIRED",
				meta_json: { path: ["generation"], equals: previous + 1 },
			},
		}),
		1,
	);
	assert.equal(await b.call(c.tenant, c.id, previous), false);
	assert.equal((await row()).status, "REAUTH_REQUIRED");
	hold = undefined;
	await callback(await start());
	await activate();
	stage = "expired lease";
	await expire();
	const cur = (await row()).generation;
	hold = async () => {
		await db.zoomConnection.update({
			where: { id: c.id },
			data: { lease: new Date(0) },
		});
	};
	assert.equal(await b.call(c.tenant, c.id, cur), false);
	assert.equal((await row()).status, "REAUTH_REQUIRED");
	await callback(await start());
	await activate();
	for (const failure of ["limited", "unavailable", "timeout"]) {
		stage = "refresh " + failure;
		await expire();
		const gen = (await row()).generation;
		const before = attempts;
		fault = failure;
		hold =
			failure === "timeout"
				? () => new Promise((r) => setTimeout(r, 5400))
				: undefined;
		assert.equal(await a.call(c.tenant, c.id, gen), false);
		assert.equal((await row()).status, "REAUTH_REQUIRED");
		assert.equal((await row()).credential, null);
		assert.equal(await b.call(c.tenant, c.id, gen), false);
		assert.equal(attempts, before + 1);
		fault = undefined;
		await callback(await start());
		await activate();
	}
	stage = "database failure after rotation";
	await expire();
	assert.match(c.id, /^[0-9a-f-]{36}$/);
	const constraint = "fault_" + c.id.replaceAll("-", "");
	assert.equal(env.ZOOM_DISPOSABLE, "1");
	hold = () =>
		db.$executeRawUnsafe(
			`ALTER TABLE "ZoomCredential" ADD CONSTRAINT ${constraint} CHECK (id <> '${c.id}'::uuid) NOT VALID`,
		);
	try {
		assert.equal(await a.call(c.tenant, c.id, (await row()).generation), false);
		assert.equal((await row()).status, "REAUTH_REQUIRED");
	} finally {
		await db.$executeRawUnsafe(
			`ALTER TABLE "ZoomCredential" DROP CONSTRAINT ${constraint}`,
		);
	}
	await callback(await start());
	await activate();
	stage = "refresh vs reconnect";
	await expire();
	let unblock, enter;
	const entered = new Promise((r) => (enter = r));
	hold = () =>
		new Promise((r) => {
			unblock = r;
			enter();
		});
	const prior = (await row()).generation;
	const late = b.call(c.tenant, c.id, prior);
	await entered;
	await post(o, "disconnect", p, { generation: prior });
	await post(p, "start", p, {}, 403);
	assert.equal((await row()).status, "REVOKE_PENDING");
	// Simulate a stranded request whose server-side effects have been
	// reconciled while its response is still delayed in transit.
	await db.zoomOperation.updateMany({
		where: { connectionId: c.id, outcome: "SENT", generation: prior },
		data: { started: new Date(0) },
	});
	await a.call("sweep");
	await resolvePending();
	await post(o, "approve", p, { generation: (await row()).generation });
	await callback(await start());
	await activate();
	unblock();
	assert.equal(await late, false);
	assert.equal((await row()).status, "CONNECTED");
	assert.equal(await a.call(c.tenant, c.id, prior), false);
	stage = "stop";
	await expire();
	const next = (await row()).generation;
	let release, notify;
	const waiting = new Promise((r) => (notify = r));
	hold = () =>
		new Promise((r) => {
			release = r;
			notify();
		});
	const old = a.call(c.tenant, c.id, next);
	await waiting;
	fail = true;
	await post(o, "disconnect", p, { generation: next });
	release();
	assert.equal(await old, false);
	assert.equal((await row()).status, "REVOKE_PENDING");
	assert.equal((await row()).credential, null);
	await resolvePending();
	stage = "database failure after exchange";
	await post(o, "approve", p, { generation: (await row()).generation });
	const unsaved = await start();
	await db.$executeRawUnsafe(
		`ALTER TABLE "ZoomCredential" ADD CONSTRAINT ${constraint} CHECK (id <> '${c.id}'::uuid) NOT VALID`,
	);
	try {
		await callback(unsaved, p, false);
		assert.equal((await row()).status, "REAUTH_REQUIRED");
		assert.equal((await row()).credential, null);
		assert.equal(
			await db.zoomOperation.count({
				where: { connectionId: c.id, kind: "ISSUE", outcome: "UNKNOWN" },
			}),
			1,
		);
	} finally {
		await db.$executeRawUnsafe(
			`ALTER TABLE "ZoomCredential" DROP CONSTRAINT ${constraint}`,
		);
	}
	await post(o, "disconnect", p, { generation: (await row()).generation });
	await resolvePending();
	stage = "event";
	host = "B1";
	fail = false;
	const beforeEvent = await row(q);
	const t = String(Math.floor(Date.now() / 1000));
	async function signedEvent(event, payload) {
		const raw = JSON.stringify({ event, payload });
		const signature =
			"v0=" +
			createHmac("sha256", env.ZOOM_EVENT_SECRET)
				.update("v0:" + t + ":" + raw)
				.digest("hex");
		return fetch(api(b.port) + "-event", {
			method: "POST",
			body: raw,
			headers: {
				"content-type": "application/json",
				"x-zm-request-timestamp": t,
				"x-zm-signature": signature,
			},
		});
	}
	const plainToken = secret();
	const crc = await signedEvent("endpoint.url_validation", { plainToken });
	assert.equal(crc.status, 200);
	assert(
		(await crc.json()).encryptedToken ===
			createHmac("sha256", env.ZOOM_EVENT_SECRET)
				.update(plainToken)
				.digest("hex"),
	);
	assert.equal(
		(
			await signedEvent("app_deauthorized", {
				client_id: randomUUID(),
				user_id: "B1" + run,
				account_id: "B" + run,
			})
		).status,
		403,
	);
	const body = JSON.stringify({
		event: "app_deauthorized",
		payload: {
			client_id: clientId,
			user_id: "B1" + run,
			account_id: "B" + run,
		},
	});
	const sig =
		"v0=" +
		createHmac("sha256", env.ZOOM_EVENT_SECRET)
			.update("v0:" + t + ":" + body)
			.digest("hex");
	for (const s of ["bad", sig, sig]) {
		const r = await fetch(api(b.port) + "-event", {
			method: "POST",
			body,
			headers: {
				"content-type": "application/json",
				"x-zm-request-timestamp": t,
				"x-zm-signature": s,
			},
		});
		assert.equal(r.status, s === sig ? 200 : 403);
	}
	assert.equal((await row(q)).status, "SUSPENDED");
	assert((await row(q)).credential.sealed === beforeEvent.credential.sealed);
	assert.equal(
		await a.call(q.tenant, beforeEvent.id, beforeEvent.generation),
		false,
	);
	await post(q, "start", q, {}, 403);
	assert.equal(
		await db.auditLog.count({
			where: { tenant_id: q.tenant, action: "zoom_SUSPENDED" },
		}),
		1,
	);
	async function reconnect() {
		await post(other, "disconnect", q, {
			generation: (await row(q)).generation,
		});
		await resolvePending(other, q);
		await post(other, "approve", q, { generation: (await row(q)).generation });
		await callback(await start(q), q);
		await activate(other, q);
	}
	await reconnect();
	const replay = await fetch(api(b.port) + "-event", {
		method: "POST",
		body,
		headers: {
			"content-type": "application/json",
			"x-zm-request-timestamp": t,
			"x-zm-signature": sig,
		},
	});
	assert.equal(replay.status, 200);
	assert.equal((await row(q)).status, "CONNECTED");
	assert.equal(m.counts().revoked, 2);
	stage = "first delivery of an old event during refresh";
	const afterReconnect = await row(q);
	await db.zoomCredential.update({
		where: { id: afterReconnect.id },
		data: { expires: new Date(0) },
	});
	let resume, rotated;
	const paused = new Promise((r) => (rotated = r));
	hold = () =>
		new Promise((r) => {
			resume = r;
			rotated();
		});
	const pending = a.call(
		q.tenant,
		afterReconnect.id,
		afterReconnect.generation,
	);
	await paused;
	async function delayed(age) {
		const raw = JSON.stringify({
			...JSON.parse(body),
			event_ts: Number(t) * 1000 - age,
		});
		const signature =
			"v0=" +
			createHmac("sha256", env.ZOOM_EVENT_SECRET)
				.update("v0:" + t + ":" + raw)
				.digest("hex");
		const r = await fetch(api(b.port) + "-event", {
			method: "POST",
			body: raw,
			headers: {
				"content-type": "application/json",
				"x-zm-request-timestamp": t,
				"x-zm-signature": signature,
			},
		});
		assert.equal(r.status, 200);
	}
	await delayed(600000);
	await delayed(3600000);
	await delayed(600000);
	resume();
	assert.equal(await pending, false);
	const suspended = await row(q);
	assert.equal(suspended.status, "SUSPENDED");
	assert(suspended.credential.sealed === afterReconnect.credential.sealed);
	assert.equal(
		await db.idempotencyKey.count({
			where: { tenant_id: q.tenant, scope: "zoom_event" },
		}),
		3,
	);
	assert.equal(
		await db.auditLog.count({
			where: { tenant_id: q.tenant, action: "zoom_SUSPENDED" },
		}),
		2,
	);
	await reconnect();
	stage = "late notice during reconnect";
	await post(other, "disconnect", q, { generation: (await row(q)).generation });
	await post(other, "approve", q, { generation: (await row(q)).generation });
	const staleReconnect = await start(q);
	await delayed(7200000);
	await callback(staleReconnect, q, false);
	assert.equal((await row(q)).status, "SUSPENDED");
	await reconnect();
	await post(other, "disconnect", q, { generation: (await row(q)).generation });
	assert.equal((await row(q)).status, "DISCONNECTED");
	assert.equal(m.counts().revoked, 5);
	assert.equal(duplicates, 0);
	assert.equal(m.counts().refreshed + 2, attempts);
	stage = "crash between exchange and save";
	host = "A2";
	await post(o, "approve", o);
	const exchange = await start(o);
	const issuedBeforeCrash = m.counts().issued;
	const dying = await worker();
	let signal, finish;
	const sent = new Promise((r) => (signal = r));
	pauseExchange = () =>
		new Promise((r) => {
			finish = r;
			signal();
		});
	const response = fetch(
		api(dying.port) + "-return?" + new URLSearchParams(exchange),
		{ headers: headers(o), redirect: "manual" },
	).catch(() => null);
	await sent;
	assert.equal(m.counts().issued, issuedBeforeCrash + 1);
	dying.kill("SIGKILL");
	assert.equal(await response, null);
	finish();
	pauseExchange = undefined;
	const lost = await row(o);
	assert.equal(lost.status, "EXCHANGING");
	await db.zoomConnection.update({
		where: { id: lost.id },
		data: { lease: new Date(0) },
	});
	// Wait for actual scheduled workers, without issuing another refresh.
	for (let n = 0; n < 65 && (await row(o)).status === "EXCHANGING"; n++)
		await new Promise((r) => setTimeout(r, 200));
	assert.equal((await row(o)).status, "REAUTH_REQUIRED");
	assert.equal(
		await db.zoomOperation.count({
			where: { connectionId: lost.id, kind: "ISSUE", outcome: "UNKNOWN" },
		}),
		1,
	);
	await callback(exchange, o, false);
	await post(o, "disconnect", o, { generation: (await row(o)).generation });
	await resolvePendingOwner();
	async function resolvePendingOwner() {
		const pending = await row(o);
		assert.equal(pending.status, "REVOKE_PENDING");
		const proof = {
			tenant: o.tenant,
			connectionId: pending.id,
			staff: o.staff,
			generation: pending.generation,
			confirmedAt: new Date(),
			receiptSha256: secret(),
			result: "ALL_GRANTS_REVOKED",
		};
		const evidenceId = await recordRevocationEvidence(proof);
		await post(o, "confirmRevocation", o, {
			connectionId: pending.id,
			generation: pending.generation,
			evidenceId,
		});
	}
	stage = "both hosts in each tenant";
	for (const [owner, subject] of [
		[o, "A2"],
		[other, "B2"],
	]) {
		host = subject;
		const status = await post(owner, "status", owner);
		await post(owner, "approve", owner, { generation: status.generation });
		await callback(await start(owner), owner);
		await activate(owner, owner);
		await post(owner, "disconnect", owner, {
			generation: (await row(owner)).generation,
		});
	}
	assert.equal(m.counts().revoked, 7);
	for (const u of [p, q, o, other]) {
		const end = await row(u);
		assert.equal(end.status, "DISCONNECTED");
		assert.equal(end.credential, null);
		assert.equal(
			await db.zoomOperation.count({
				where: {
					connectionId: end.id,
					outcome: { in: ["SENT", "UNKNOWN", "VERIFIED"] },
				},
			}),
			0,
		);
		assert.equal(await db.zoomHostApproval.count({ where: { id: end.id } }), 0);
	}
	console.log(
		"PASS two APIs, two tenants, four staff",
		env.ZOOM_OAUTH_MODE,
		m.counts(),
	);
}
if (process.argv[2] === "child") child();
else {
	const timer = setTimeout(() => {
		console.error("timeout", stage);
		process.exit(1);
	}, 90000);
	main()
		.catch((e) => {
			console.error(
				"FAIL",
				stage,
				e.name,
				e.stack?.match(/test-zoom.cjs:\d+/g),
			);
			process.exitCode = 1;
		})
		.finally(async () => {
			for (const c of children) c.kill();
			mock?.close();
			await db.$disconnect();
			clearTimeout(timer);
		});
}
