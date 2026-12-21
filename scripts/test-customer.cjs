// Run against a built test checkout and a migrated, disposable Unix-socket Postgres.
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { spawn } = require("node:child_process");
const { createRequire } = require("node:module");
const path = require("node:path");

const env = process.env;
const db = new URL(env.DATABASE_URL);
if (
	db.hostname !== "localhost" ||
	!require("./test-socket.cjs")(db) ||
	env.NODE_ENV !== "test" ||
	env.GRAPH_MOCK !== "true" ||
	env.ZOOM_MOCK !== "true" ||
	env.APP_URL !== "http://127.0.0.1:18304" ||
	env.API_BASE_URL !== "http://127.0.0.1:18404"
)
	throw new Error(
		"Dedicated test DB, mock providers and loopback origins required",
	);
env.JWT_SECRET = randomUUID();
const apiRequire = createRequire(path.resolve("apps/api/package.json"));
const tools = createRequire(path.join(env.QA_TOOLS, "package.json"));
const { prisma } = apiRequire("./dist/prisma");
const { createApi } = apiRequire("./dist/server");
const { GraphMailSender } = apiRequire("./dist/mail/graph-mail-sender");
const crypto = require("node:crypto");
const jwt = apiRequire("jsonwebtoken");
const { hash } = apiRequire("./dist/customer-auth");
const chromium = tools("@sparticuz/chromium"),
	pw = tools("playwright-core");
const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", {
	modulusLength: 2048,
});
const wrong = crypto.generateKeyPairSync("rsa", {
	modulusLength: 2048,
}).privateKey;
const keys = [
	{
		...publicKey.export({ format: "jwk" }),
		kid: "test",
		alg: "RS256",
		use: "sig",
	},
];
const codes = new Map(),
	inbox = [];
GraphMailSender.prototype.send = async (m) => {
	inbox.push(m.body.split("\n").pop());
};
let stage = "setup",
	api,
	web,
	browser,
	issuer,
	mode = "",
	sub = randomUUID(),
	email = sub + "@example.invalid";
const check = (x) => {
	if (!x) throw Error("check");
};
const client = randomUUID();
const op = require("node:http").createServer(async (req, res) => {
	const u = new URL(req.url, issuer);
	const json = (v) => {
		res.setHeader("content-type", "application/json");
		res.end(JSON.stringify(v));
	};
	if (u.pathname.endsWith("/openid-configuration"))
		return json({
			issuer,
			authorization_endpoint: issuer + "/authorize",
			token_endpoint: issuer + "/token",
			jwks_uri: issuer + "/keys",
			response_types_supported: ["code"],
			subject_types_supported: ["public"],
			id_token_signing_alg_values_supported: ["RS256"],
			code_challenge_methods_supported: ["S256"],
		});
	if (u.pathname === "/keys") return json({ keys });
	if (u.pathname === "/authorize") {
		const args = u.searchParams;
		if (
			args.get("code_challenge_method") !== "S256" ||
			args.get("redirect_uri") !== env.APP_URL + "/manage/api/callback"
		) {
			res.statusCode = 400;
			return res.end();
		}
		const code = randomUUID();
		codes.set(code, {
			nonce: args.get("nonce"),
			challenge: args.get("code_challenge"),
		});
		const dest = new URL(args.get("redirect_uri"));
		dest.searchParams.set("code", code);
		dest.searchParams.set("state", args.get("state"));
		res.writeHead(302, { location: dest.href });
		return res.end();
	}
	if (u.pathname !== "/token") {
		res.statusCode = 404;
		return res.end();
	}
	let body = "";
	for await (const chunk of req) body += chunk;
	const args = new URLSearchParams(body),
		id = args.get("code"),
		claim = codes.get(id);
	codes.delete(id);
	if (
		!claim ||
		mode === "pkce" ||
		crypto
			.createHash("sha256")
			.update(args.get("code_verifier"))
			.digest("base64url") !== claim.challenge
	) {
		res.statusCode = 400;
		return json({ error: "invalid_grant" });
	}
	const token = jwt.sign(
		{
			sub,
			iss: mode === "issuer" ? "invalid" : issuer,
			aud: mode === "aud" ? "bad" : client,
			nonce:
				mode === "nonce"
					? "bad"
					: mode === "missingNonce"
						? undefined
						: claim.nonce,
			email,
			email_verified: mode === "missing" ? undefined : mode !== "unverified",
			azp: mode === "azp" ? "other" : client,
		},
		mode === "none" ? null : mode === "signature" ? wrong : privateKey,
		{
			algorithm: mode === "none" ? "none" : "RS256",
			keyid: "test",
			expiresIn: mode === "expired" ? -90 : 300,
		},
	);
	json({ access_token: randomUUID(), token_type: "Bearer", id_token: token });
});
const endpoint = env.API_BASE_URL + "/v1/customer/";
const headers = {
	"content-type": "application/json",
	"x-manage": "1",
	origin: env.APP_URL,
};
const cookies = (r) =>
	r.headers
		.getSetCookie()
		.map((c) => c.split(";")[0])
		.join("; ");
async function begin(cookie = "") {
	const login = await fetch(endpoint + "login", {
		headers: { ...headers, cookie },
		method: "POST",
		body: "{}",
	});
	check(login.status === 201);
	const url = (await login.json()).url;
	check(url.startsWith(issuer + "/authorize?"));
	const auth = await fetch(url, { redirect: "manual" });
	const dest = new URL(auth.headers.get("location"));
	return { dest, cookie: cookies(login) + "; " + cookie };
}
async function finish({ dest, cookie }) {
	return fetch(endpoint + "callback" + dest.search, {
		headers: { cookie },
		redirect: "manual",
	});
}
async function oidc() {
	for (mode of [
		"issuer",
		"aud",
		"signature",
		"none",
		"expired",
		"azp",
		"nonce",
		"missingNonce",
		"pkce",
		"unverified",
		"missing",
		"state",
		"missingState",
		"timeout",
	]) {
		stage = "OIDC " + mode;
		const a = await begin();
		if (mode === "state") a.dest.searchParams.set("state", "bad");
		if (mode === "missingState") a.dest.searchParams.delete("state");
		if (mode === "timeout")
			await prisma.loginAttempt.updateMany({ data: { expires: new Date(0) } });
		const r = await finish(a);
		check(
			r.headers.get("location") === "/manage?error=login" &&
				!cookies(r).includes("booking-session="),
		);
	}
	mode = "";
	stage = "parallel login";
	const attempts = await Promise.all([begin(), begin()]);
	const results = await Promise.all(attempts.map(finish));
	check(results.every((r) => r.headers.get("location") === "/manage"));
	check((await prisma.user.count({ where: { issuer, sub } })) === 1);
	check(
		(await finish(attempts[0])).headers.get("location") ===
			"/manage?error=login",
	);
	const reuse = await begin();
	reuse.dest.searchParams.set(
		"code",
		attempts[0].dest.searchParams.get("code"),
	);
	check(
		(await finish(reuse)).headers.get("location") === "/manage?error=login",
	);
	stage = "rotation";
	const first = cookies(results[0])
		.split("; ")
		.find((v) => v.startsWith("booking-session="));
	check(
		results[0].headers
			.getSetCookie()
			.every(
				(c) =>
					/HttpOnly/.test(c) &&
					/SameSite=Lax/.test(c) &&
					/Path=\//.test(c) &&
					!c.includes("Domain="),
			),
	);
	check(first.includes("booking-session="));
	email = randomUUID() + "@example.invalid";
	const second = await begin(first);
	second.dest.searchParams.set("returnTo", "https://invalid.example");
	check((await finish(second)).headers.get("location") === "/manage");
	check(
		(await fetch(endpoint + "me", { headers: { cookie: first } })).status ===
			401,
	);
	const original = sub;
	sub = randomUUID();
	check((await finish(await begin())).headers.get("location") === "/manage");
	check((await prisma.user.count({ where: { issuer, email } })) === 2);
	sub = original;
	await prisma.user.update({
		where: { issuer_sub: { issuer, sub } },
		data: { active: false },
	});
	check(
		(await finish(await begin())).headers.get("location") ===
			"/manage?error=login",
	);
	console.log(
		"PASS OIDC negative cases, code replay, identity, rotation and concurrent login",
	);
}
let zoomMock, zoomHost, rejectRevoke;
async function flow(width) {
	const people = [randomUUID(), randomUUID()];
	env.CUSTOMER_CREATORS = people
		.map((p) => hash(JSON.stringify([issuer, p])))
		.join(",");
	const [a, b] = await Promise.all(
		people.map(async () => {
			const ctx = await browser.newContext({
				viewport: { width, height: 840 },
			});
			const p = await ctx.newPage();
			p.setDefaultTimeout(5500);
			return p;
		}),
	);
	const button = (p, name) => p.getByRole("button", { name, exact: true });
	const labels = ["企業A", "企業B"];
	const ids = [];
	for (const [i, p] of [a, b].entries()) {
		stage = "login " + width + " " + i;
		sub = people[i];
		email = sub + "@example.invalid";
		await p.goto(env.APP_URL + "/manage");
		await p.locator("fieldset:not([disabled])").waitFor();
		await button(p, "ログイン").press("Enter");
		await p.getByLabel("組織名", { exact: true }).fill(labels[i]);
		stage = "create " + width;
		const slug = "org-" + randomUUID();
		await p.getByLabel(/識別子/).fill(slug);
		await button(p, "組織を作成").dblclick();
		await p.getByRole("heading", { name: labels[i] }).waitFor();
		const t = await prisma.tenant.findUniqueOrThrow({ where: { slug } });
		ids.push(t.id);
		const staff = await prisma.salesperson.create({
			data: {
				tenant_id: t.id,
				display_name: "staff-" + i,
				graph_user_id: randomUUID(),
				timezone: "Asia/Tokyo",
			},
		});
		const customer = await prisma.customer.create({
			data: { tenant_id: t.id, email },
		});
		await prisma.booking.create({
			data: {
				tenant_id: t.id,
				customer_id: customer.id,
				salesperson_id: staff.id,
				start_at_utc: new Date(Date.now() + 86400000),
				end_at_utc: new Date(Date.now() + 90000000),
				status: "confirmed",
				idempotency_key: randomUUID(),
			},
		});
		await p.reload();
		await p.getByText("staff-" + i, { exact: true }).waitFor();
		stage = "Zoom " + width;
		zoomHost = randomUUID();
		await button(p, "接続状態を確認").click();
		await p.getByLabel("担当者本人").selectOption({ index: 1 });
		await button(p, "接続を許可").click();
		await Promise.all([
			p.waitForResponse(
				(r) =>
					r.url().startsWith(env.APP_URL + "/manage/api/zoom-return") &&
					r.status() === 303,
			),
			button(p, "本人として接続・再認可").click(),
		]);

		await p.waitForURL(env.APP_URL + "/manage");
		await button(p, "接続状態を確認").click();
		await button(p, "本人を確認して有効化").click();
		await p.getByText(/^CONNECTED/).waitFor();
		rejectRevoke = i === 1;
		await button(p, "接続解除").click();
		if (rejectRevoke) {
			await p.getByText(/外部失効未確認/).waitFor();
			check(!(await button(p, "接続を許可").count()));
			check(!(await button(p, "失効証跡を確認して解除を完了").count()));
			const c = await prisma.zoomConnection.findFirstOrThrow({
				where: { staff: staff.id },
			});
			check(c.status === "REVOKE_PENDING");
			const { recordRevocationEvidence } = apiRequire("./dist/zoom-operations");
			await recordRevocationEvidence({
				tenant: t.id,
				connectionId: c.id,
				staff: staff.id,
				generation: c.generation,
				confirmedAt: new Date(),
				receiptSha256: crypto.randomBytes(32).toString("hex"),
				result: "ALL_GRANTS_REVOKED",
			});
			await button(p, "接続状態を確認").click();
			await button(p, "失効証跡を確認して解除を完了").click();
			await p.getByText(/^DISCONNECTED/).waitFor();
			check(
				(await prisma.auditLog.count({
					where: { target_id: c.id, action: "zoom_reconciled" },
				})) === 1,
			);
			rejectRevoke = false;
		}
		await p.getByText(/^DISCONNECTED/).waitFor();
		check((await button(p, "本人として接続・再認可").count()) === 0);
		stage = "Zoom stale consent " + width;
		await p.getByLabel("担当者本人").selectOption({ index: 1 });
		await button(p, "接続を許可").click();
		const tab = await p.context().newPage();
		tab.setDefaultTimeout(6000);
		let resume, started;
		const waiting = new Promise((r) => (started = r));
		await p.route(
			"http://127.0.0.1:18529/oauth/authorize?*",
			async (route) => {
				await new Promise((r) => {
					resume = r;
					started();
				});
				await route.continue();
			},
			{ times: 1 },
		);
		const consent = button(p, "本人として接続・再認可").click({
			noWaitAfter: true,
		});
		await waiting;
		await tab.goto(env.APP_URL + "/manage");
		await button(tab, "接続状態を確認").click();
		await button(tab, "接続解除").click();
		await tab.getByText(/^DISCONNECTED/).waitFor();
		await tab.close();
		await p.bringToFront();
		resume();
		await consent;
		await p.waitForURL(env.APP_URL + "/manage?error=zoom");
		await p.getByText(/Zoom接続に失敗/).waitFor();
		stage = "Zoom demotion " + width;
		await button(p, "接続状態を確認").click();
		await p.getByText(/^DISCONNECTED/).waitFor();
		await prisma.membership.updateMany({
			where: { tenantId: t.id },
			data: { role: "ADMIN", version: { increment: 1 } },
		});
		await button(p, "接続状態を確認").click();
		await p.getByText(/接続を確認できません/).waitFor();
		check(!(await button(p, "接続を許可").count()));
		await p.reload();
		await p.getByText("staff-" + i, { exact: true }).waitFor();
		check(!(await button(p, "接続状態を確認").count()));
		await prisma.membership.updateMany({
			where: { tenantId: t.id },
			data: { role: "OWNER", version: { increment: 1 } },
		});
		await p.reload();
		await button(p, "接続状態を確認").waitFor();
		check(
			(
				await prisma.zoomConnection.findFirstOrThrow({
					where: { staff: staff.id },
				})
			).status === "DISCONNECTED",
		);
		check(
			await p.evaluate(
				() => document.documentElement.scrollWidth <= innerWidth,
			),
		);
	}
	stage = "tenant boundary";
	const command = (p, body) =>
		p.evaluate(
			async (data) =>
				(
					await fetch("/manage/api/command", {
						method: "POST",
						headers: { "content-type": "application/json", "x-manage": "1" },
						body: JSON.stringify(data),
					})
				).status,
			body,
		);
	await a.goto(env.APP_URL + "/manage?tenantId=" + ids[1]);
	await a.getByText("staff-0", { exact: true }).waitFor();
	check(!(await a.locator("body").innerText()).includes("staff-1"));
	check(
		(await command(a, { op: "rename", tenantId: ids[1], name: "bad" })) === 403,
	);
	check(
		(await prisma.tenant.findUnique({ where: { id: ids[1] } })).name ===
			labels[1],
	);
	stage = "invite";
	await a.getByLabel("招待先メール").fill(email);
	await button(a, "招待を送信").click();
	await a.getByText("招待を送信しました。").waitFor();
	check(inbox.length === 1);
	await b.getByLabel("招待コード").fill(inbox.pop());
	await button(b, "招待を受諾").click();
	await b.getByRole("heading", { name: labels[0] }).waitFor();
	check((await button(b, "招待を送信").count()) === 0);
	check(
		(await command(b, { op: "rename", tenantId: ids[0], name: "bad" })) === 403,
	);
	check(!(await button(b, "接続状態を確認").count()));
	stage = "switch";
	await button(b, "企業B ・ OWNER").click();
	await b.getByText("staff-1", { exact: true }).waitFor();
	await button(b, "企業A ・ MEMBER").click();
	await b.getByText("staff-0", { exact: true }).waitFor();
	await a.reload();
	const row = a
		.locator("div")
		.filter({ has: a.getByText(email + " ・ MEMBER", { exact: true }) })
		.last();
	a.once("dialog", (d) => d.accept());
	await row.getByRole("button", { name: "所属解除" }).click();
	await a.getByText("操作が完了しました。").waitFor();
	check((await command(b, { op: "dashboard", tenantId: ids[0] })) === 403);
	await b.reload();
	await button(b, "企業B ・ OWNER").waitFor();
	stage = "timeout";
	await prisma.customerSession.updateMany({
		where: { user: { sub: people[1] } },
		data: { idle: new Date(0) },
	});
	await button(b, "企業B ・ OWNER").click();
	await b.getByText(/セッションが終了/).waitFor();
	const loggedOut = a.waitForURL(env.APP_URL + "/manage");
	await button(a, "ログアウト").click();
	await loggedOut;
	await button(a, "ログイン").waitFor();
	await a.goBack();
	await a.reload();
	await button(a, "ログイン").waitFor();
	mode = "signature";
	await button(a, "ログイン").click();
	await a.getByText(/ログインできません/).waitFor();
	mode = "";
	for (const p of [a, b]) await p.context().close();
	console.log("PASS customer UI", width);
}
(async () => {
	await new Promise((resolve) => op.listen(0, "127.0.0.1", resolve));
	issuer = "http://127.0.0.1:" + op.address().port;
	Object.assign(env, {
		OIDC_ISSUER: issuer,
		OIDC_CLIENT_ID: client,
		OIDC_CLIENT_SECRET: randomUUID(),
		INVITATION_MAIL_DIRECTORY: "mock",
	});
	env.ZOOM_TEST_KEY_1 = crypto.randomBytes(32).toString("hex");
	env.ZOOM_OAUTH_MODE = "confidential";
	env.ZOOM_OAUTH_CLIENT_ID = randomUUID();
	env.ZOOM_OAUTH_CLIENT_SECRET = randomUUID();
	api = await createApi();
	await api.listen(18404, "127.0.0.1");
	await oidc();
	stage = "login rate limit";
	check(
		(await fetch(endpoint + "login", { method: "POST", headers, body: "{}" }))
			.status === 429,
	);
	console.log("PASS login rate limit");
	// Independent browser suite with a new API instance and the same security configuration.
	await api.close();
	api = await createApi();
	await api.listen(18404, "127.0.0.1");
	web = spawn(
		process.execPath,
		[
			"node_modules/next/dist/bin/next",
			"start",
			"-H",
			"127.0.0.1",
			"-p",
			"18304",
		],
		{
			cwd: "apps/web",
			stdio: "ignore",
			env: {
				...Object.fromEntries(
					Object.entries(env).filter(([k]) => !k.startsWith("ZOOM_")),
				),
				NODE_ENV: "production",
			},
		},
	);
	for (let i = 0; i < 100; i++) {
		if (
			await fetch(env.APP_URL).then(
				() => true,
				() => false,
			)
		)
			break;
		await new Promise((r) => setTimeout(r, 100));
	}
	browser = await pw.chromium.launch({
		args: chromium.args.filter(
			(a) =>
				![
					"--single-process",
					"--disable-web-security",
					"--disable-site-isolation-trials",
				].includes(a),
		),
		executablePath: await chromium.executablePath(),
		headless: true,
	});
	const { fixture, redirect } = await import(
		"../docs/commercialization/execution/fixtures/t09/zoom-mock.mjs"
	);
	const m = fixture();
	zoomMock = require("node:http").createServer(async (req, res) => {
		const u = new URL(req.url, "http://127.0.0.1");
		if (u.pathname === "/oauth/authorize") {
			const q = u.searchParams;
			if (
				q.has("code_challenge") ||
				q.has("client_secret") ||
				q.get("client_id") !== env.ZOOM_OAUTH_CLIENT_ID ||
				q.get("redirect_uri") !== env.APP_URL + "/manage/api/zoom-return"
			)
				return res.end();
			const pair = m.consent("A1", q.get("state"), {
				proof: q.get("code_challenge"),
			});
			res.writeHead(302, {
				Location: q.get("redirect_uri") + "?" + new URLSearchParams(pair),
			});
			return res.end();
		}
		let body = "";
		for await (const part of req) body += part;
		const f = new URLSearchParams(body);
		let result;
		if (
			u.pathname.startsWith("/oauth/") &&
			req.headers.authorization !==
				"Basic " +
					Buffer.from(
						env.ZOOM_OAUTH_CLIENT_ID + ":" + env.ZOOM_OAUTH_CLIENT_SECRET,
					).toString("base64")
		)
			return res.end();
		if (u.pathname === "/oauth/token")
			result = m.exchange({
				code: f.get("code"),
				uri: redirect,
				verifier: f.get("code_verifier"),
			});
		else if (u.pathname === "/oauth/revoke")
			result = {
				status:
					m.revoke(f.get("token"), rejectRevoke).status === 200
						? "success"
						: "error",
			};
		else
			result = {
				...m.me(req.headers.authorization.slice(7)),
				id: zoomHost,
				account_id: zoomHost,
			};
		res.end(JSON.stringify(result));
	});
	await new Promise((r) => zoomMock.listen(18529, "127.0.0.1", r));
	for (const width of [375, 1280]) await flow(width);
})()
	.catch((e) => {
		console.error(
			"FAIL",
			stage,
			e.name,
			e.stack
				?.split("\n")
				.filter((x) => x.includes("test-customer.cjs:"))
				.map((s) => s.match(/cjs:\d+/)?.[0]),
		);
		process.exitCode = 1;
	})
	.finally(async () => {
		await browser?.close();
		web?.kill();
		await api?.close();
		op.close();
		zoomMock?.close();
		await prisma.$disconnect();
	});
