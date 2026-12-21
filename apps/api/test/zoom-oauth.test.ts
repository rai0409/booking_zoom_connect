import { randomBytes, randomUUID } from "node:crypto";
import { validateZoomStartup, zoomOAuth } from "../src/zoom-oauth";
import { initializeZoomKeys } from "../src/zoom-vault";

const initial = process.env;
const id = randomUUID();
const secret = randomUUID();
const mock = jest.fn();
const originalFetch = global.fetch;
const payload = () => ({
	access_token: randomUUID(),
	refresh_token: randomUUID(),
	token_type: "bearer",
	expires_in: 3600,
	scope: "user:read:user",
});
function setup(mode: string) {
	process.env = {
		NODE_ENV: "test",
		ZOOM_MOCK: "true",
		APP_URL: "http://127.0.0.1:18181",
		ZOOM_TEST_KEY_1: randomBytes(32).toString("hex"),
		ZOOM_OAUTH_MODE: mode,
		...(mode === "public"
			? { ZOOM_PUBLIC_ID: id }
			: { ZOOM_OAUTH_CLIENT_ID: id, ZOOM_OAUTH_CLIENT_SECRET: secret }),
	};
}
beforeEach(() => {
	mock.mockReset();
	global.fetch = mock;
	setup("confidential");
});
afterEach(() => {
	global.fetch = originalFetch;
	process.env = initial;
});
test.each([
	{ ZOOM_PUBLIC_ID: id },
	{ ZOOM_OAUTH_CLIENT_SECRET: "" },
	{ ZOOM_OAUTH_CLIENT_ID: "" },
	{ ZOOM_OAUTH_MODE: "" },
	{ ZOOM_OAUTH_MODE: "other" },
	{ ZOOM_CLIENT_SECRET: secret },
	{ ZOOM_ACCOUNT_ID: id },
	{ ZOOM_EVENT_SECRET: secret },
	{ ZOOM_MOCK: "false" },
	{ ZOOM_OAUTH_MODE: "public", ZOOM_PUBLIC_ID: id },
])("refuses incomplete or mixed configuration %#", (env) => {
	Object.assign(process.env, env);
	expect(validateZoomStartup).toThrow();
	expect(zoomOAuth).toThrow();
	expect(mock).not.toHaveBeenCalled();
});
test("production confidential startup requires HTTPS, event key and a dedicated vault", async () => {
	Object.assign(process.env, { NODE_ENV: "production", ZOOM_MOCK: "false" });
	expect(validateZoomStartup).toThrow();
	process.env.APP_URL = "https://example.invalid";
	expect(validateZoomStartup).toThrow();
	process.env.ZOOM_EVENT_SECRET = randomUUID();
	expect(validateZoomStartup).not.toThrow();
	await expect(initializeZoomKeys()).rejects.toThrow();
	expect(mock).not.toHaveBeenCalled();
});
describe.each(["public", "confidential"])("%s client", (mode) => {
	beforeEach(() => setup(mode));
	test("binds flow and grants to the app, callback and client type", async () => {
		const a = zoomOAuth();
		mock
			.mockResolvedValueOnce(Response.json(payload()))
			.mockResolvedValueOnce(Response.json({ id, account_id: randomUUID() }));
		const { p } = await a.exchange(randomUUID(), randomUUID());
		const session = randomUUID();
		for (const change of ["type", "id", "origin"]) {
			setup(
				change === "type"
					? mode === "public"
						? "confidential"
						: "public"
					: mode,
			);
			if (change === "id")
				process.env[
					mode === "public" ? "ZOOM_PUBLIC_ID" : "ZOOM_OAUTH_CLIENT_ID"
				] = randomUUID();
			if (change === "origin") process.env.APP_URL = "https://other.invalid";
			const b = zoomOAuth();
			expect(b.session(session)).not.toEqual(a.session(session));
			expect(() => b.refresh(p)).toThrow();
			await expect(b.revoke(p)).rejects.toThrow();
		}
		expect(() => a.refresh(payload())).toThrow();
		expect(mock).toHaveBeenCalledTimes(2);
	});
	test("sends only the expected fields and never retries failed client authentication", async () => {
		const client = zoomOAuth(),
			state = randomUUID();
		const url = new URL(client.authorize(state));
		expect([...url.searchParams.keys()].sort()).toEqual(
			[
				"client_id",
				"redirect_uri",
				"response_type",
				"state",
				...(mode === "public"
					? ["code_challenge", "code_challenge_method"]
					: []),
			].sort(),
		);
		expect(url.href.includes(secret)).toBe(false);
		mock
			.mockResolvedValueOnce(Response.json(payload()))
			.mockResolvedValueOnce(Response.json({ id, account_id: randomUUID() }));
		const { p } = await client.exchange(randomUUID(), state);
		mock.mockImplementation(() =>
			Promise.resolve(new Response(secret, { status: 401 })),
		);
		await expect(client.refresh(p)).rejects.toThrow("Service Unavailable");
		await expect(client.revoke(p)).rejects.toThrow("Service Unavailable");
		await expect(client.exchange(randomUUID(), state)).rejects.toThrow(
			"Service Unavailable",
		);
		expect(mock).toHaveBeenCalledTimes(5);
		for (const [target, req] of mock.mock.calls) {
			expect(req.redirect).toBe("error");
			expect(new URL(target).origin).toBe(url.origin);
			if (!req.body) {
				expect(req.headers.Authorization === "Bearer " + p.access_token).toBe(
					true,
				);
				continue;
			}
			const fields = req.body as URLSearchParams;
			expect(fields.has("client_secret")).toBe(false);
			expect(fields.has("client_id")).toBe(mode === "public");
			expect(fields.has("code_verifier")).toBe(
				mode === "public" && fields.has("code"),
			);
			expect(
				req.headers.Authorization ===
					(mode === "public"
						? undefined
						: "Basic " + Buffer.from(id + ":" + secret).toString("base64")),
			).toBe(true);
		}
	});
	test.each([
		{ scope: "" },
		{ scope: "user:read:user meeting:write:meeting" },
		{ token_type: "other" },
		{ refresh_token: "" },
		{ expires_in: 0 },
	])("rejects malformed grants before identity lookup %#", async (change) => {
		mock.mockResolvedValueOnce(Response.json({ ...payload(), ...change }));
		await expect(
			zoomOAuth().exchange(randomUUID(), randomUUID()),
		).rejects.toThrow();
		expect(mock).toHaveBeenCalledTimes(1);
	});
});

test("a PKCE callback uses the original key version, never a substitute", async () => {
	setup("public");
	const start = zoomOAuth();
	const state = randomUUID(),
		digest = randomUUID();
	const flow = start.session(digest);
	const challenge = new URL(start.authorize(state)).searchParams.get(
		"code_challenge",
	);
	process.env.ZOOM_VERSION = "2";
	process.env.ZOOM_TEST_KEY_2 = randomBytes(32).toString("hex");
	const callback = zoomOAuth();
	expect(() => callback.resume(randomUUID(), flow)).toThrow();
	expect(() => callback.resume(digest, flow.slice(0, -1) + "2")).toThrow();
	mock
		.mockResolvedValueOnce(Response.json(payload()))
		.mockResolvedValueOnce(Response.json({ id, account_id: randomUUID() }));
	await callback.exchange(randomUUID(), state, callback.resume(digest, flow));
	const verifier = mock.mock.calls[0][1].body.get("code_verifier");
	expect(
		require("node:crypto")
			.createHash("sha256")
			.update(verifier)
			.digest("base64url"),
	).toEqual(challenge);
	delete process.env.ZOOM_TEST_KEY_1;
	expect(() => callback.resume(digest, flow)).toThrow();
});
