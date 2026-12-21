import { createHash, createHmac } from "node:crypto";
import { ServiceUnavailableException } from "@nestjs/common";
import { hash, origin } from "./customer-auth";
import { zoomRing, type Pair } from "./zoom-vault";

export const identityScope = "user:read:user";

function requireValid(x: unknown): asserts x {
	if (!x) throw new ServiceUnavailableException();
}

// Select exactly one set of application credentials. Never use legacy S2S settings.
export function zoomClient() {
	const {
		ZOOM_OAUTH_MODE: mode,
		ZOOM_PUBLIC_ID: publicId,
		ZOOM_OAUTH_CLIENT_ID: id,
		ZOOM_OAUTH_CLIENT_SECRET: secret,
	} = process.env;
	requireValid(
		!process.env.ZOOM_ACCOUNT_ID &&
			!process.env.ZOOM_CLIENT_ID &&
			!process.env.ZOOM_CLIENT_SECRET,
	);
	if (mode === "public") {
		requireValid(!id && !secret && publicId && /^[\w.-]+$/.test(publicId));
		return { mode, client_id: publicId } as const;
	}
	requireValid(
		mode === "confidential" &&
			!publicId &&
			id &&
			/^[\w.-]+$/.test(id) &&
			secret &&
			/^[!-~]{16,}$/.test(secret) &&
			secret !== id &&
			secret !== process.env.ZOOM_EVENT_SECRET,
	);
	return { mode, client_id: id, secret } as const;
}

export function validateZoomStartup() {
	const e = process.env;
	if (
		![
			e.ZOOM_OAUTH_MODE,
			e.ZOOM_PUBLIC_ID,
			e.ZOOM_OAUTH_CLIENT_ID,
			e.ZOOM_OAUTH_CLIENT_SECRET,
			e.ZOOM_EVENT_SECRET,
		].some(Boolean)
	)
		return;
	zoomClient();
	origin();
	if (e.NODE_ENV === "production")
		requireValid(e.ZOOM_EVENT_SECRET && e.ZOOM_EVENT_SECRET.length >= 32);
	else requireValid(e.NODE_ENV === "test" && e.ZOOM_MOCK === "true");
}

export function zoomOAuth() {
	const client = zoomClient();
	const test =
		process.env.NODE_ENV === "test" && process.env.ZOOM_MOCK === "true";
	requireValid(
		test ||
			(process.env.NODE_ENV === "production" &&
				process.env.ZOOM_MOCK !== "true"),
	);
	const ring = zoomRing();
	ring.resolve(ring.current);
	const base = test ? "http://127.0.0.1:18529" : "https://zoom.us";
	const api = test ? base : "https://api.zoom.us";
	const redirect_uri = origin() + "/manage/api/zoom-return";
	const { client_id } = client;
	const binding = hash(
		JSON.stringify([base, client.mode, client_id, redirect_uri]),
	);
	// Keep the PKCE key version inside the server-side transaction. A different
	// worker may have rotated its current key between authorize and callback.
	const current = client.mode === "public" ? ring.current : "";
	const session = (digest: string, version = current) =>
		hash(JSON.stringify([binding, digest, version])) + ":" + version;
	const proof = (state: string, version = current) =>
		createHmac("sha256", ring.resolve(version))
			.update("pkce:" + state)
			.digest("base64url");

	async function request(url: string, init: RequestInit) {
		try {
			const r = await fetch(url, {
				...init,
				redirect: "error",
				signal: AbortSignal.timeout(5000),
			});
			requireValid(r.ok);
			return await r.json();
		} catch {
			throw new ServiceUnavailableException();
		}
	}
	function post(
		path: "/oauth/token" | "/oauth/revoke",
		fields: Record<string, string>,
	) {
		const body = new URLSearchParams(fields);
		const headers: Record<string, string> = {
			"Content-Type": "application/x-www-form-urlencoded",
		};
		if (client.mode === "public") body.set("client_id", client_id);
		else
			headers.Authorization =
				"Basic " +
				Buffer.from(client_id + ":" + client.secret).toString("base64");
		return request(base + path, { method: "POST", headers, body });
	}
	async function issue(fields: Record<string, string>) {
		const p = await post("/oauth/token", fields);
		requireValid(
			p?.scope === identityScope &&
				typeof p.token_type === "string" &&
				p.token_type.toLowerCase() === "bearer" &&
				typeof p.access_token === "string" &&
				p.access_token &&
				typeof p.refresh_token === "string" &&
				p.refresh_token &&
				Number.isInteger(p.expires_in) &&
				p.expires_in > 60 &&
				p.expires_in <= 3600,
		);
		const me = await request(api + "/v2/users/me", {
			headers: { Authorization: "Bearer " + p.access_token },
		});
		requireValid(
			typeof me?.id === "string" &&
				me.id &&
				typeof me.account_id === "string" &&
				me.account_id,
		);
		return {
			p: {
				access_token: p.access_token as string,
				refresh_token: p.refresh_token as string,
				binding,
			},
			subject: me.id as string,
			account: me.account_id as string,
			expires: new Date(Date.now() + (p.expires_in - 60) * 1000),
		};
	}
	function verify(pair: Pair) {
		// Old envelopes have no application identity. They require reconciliation.
		requireValid(pair.binding === binding);
	}
	return {
		verify,
		session,
		resume(digest: string, stored: string) {
			const version = stored.slice(65);
			requireValid(
				stored === session(digest, version) &&
					(client.mode === "public"
						? /^[a-zA-Z0-9_.-]{1,64}$/.test(version)
						: version === ""),
			);
			if (version) ring.resolve(version);
			return version;
		},
		authorize(state: string) {
			const q = new URLSearchParams({
				client_id,
				redirect_uri,
				response_type: "code",
				state,
			});
			if (client.mode === "public") {
				q.set(
					"code_challenge",
					createHash("sha256").update(proof(state)).digest("base64url"),
				);
				q.set("code_challenge_method", "S256");
			}
			return base + "/oauth/authorize?" + q;
		},
		exchange(code: string, state: string, version = current) {
			const fields: Record<string, string> = {
				grant_type: "authorization_code",
				code,
				redirect_uri,
			};
			if (client.mode === "public")
				fields.code_verifier = proof(state, version);
			return issue(fields);
		},
		refresh(pair: Pair) {
			verify(pair);
			return issue({
				grant_type: "refresh_token",
				refresh_token: pair.refresh_token,
			});
		},
		async revoke(pair: Pair) {
			verify(pair);
			const r = await post("/oauth/revoke", { token: pair.access_token });
			requireValid(r?.status === "success");
		},
	};
}
