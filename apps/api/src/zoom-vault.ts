import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { ZoomConnection, ZoomCredential } from "@prisma/client";
import { ServiceUnavailableException } from "@nestjs/common";
export interface KeyRing {
	readonly current: string;
	resolve(version: string): Buffer;
}
let provisioned: KeyRing | undefined;
export type ZoomKeyProvider = () => Promise<KeyRing>;

function checked(ring: KeyRing, version: string) {
	try {
		if (/^[a-zA-Z0-9_.-]{1,64}$/.test(version)) {
			const bytes = ring.resolve(version);
			if (
				Buffer.isBuffer(bytes) &&
				bytes.length === 32 &&
				new Set(bytes).size >= 16
			)
				return Buffer.from(bytes);
		}
	} catch {
		// Provider exceptions may contain sensitive identifiers.
	}
	throw new ServiceUnavailableException();
}

// The composition root supplies a trusted KMS adapter, never a module path
// from the request or a raw key from a development environment variable.
export function installZoomKeys(ring: KeyRing) {
	if (provisioned) throw new ServiceUnavailableException();
	const current = ring.current;
	checked(ring, current);
	provisioned = Object.freeze({
		current,
		resolve: (version: string) => checked(ring, version),
	});
}
export async function initializeZoomKeys(provider?: ZoomKeyProvider) {
	if (
		process.env.NODE_ENV !== "production" ||
		!(process.env.ZOOM_PUBLIC_ID || process.env.ZOOM_OAUTH_MODE)
	)
		return;
	try {
		if (provider) installZoomKeys(await provider());
		const ring = zoomRing();
		ring.resolve(ring.current);
	} catch {
		throw new ServiceUnavailableException();
	}
}
export function zoomRing(): KeyRing {
	if (process.env.NODE_ENV === "production" && provisioned) return provisioned;
	if (process.env.NODE_ENV !== "test" || process.env.ZOOM_MOCK !== "true")
		throw new ServiceUnavailableException();
	return {
		current: process.env.ZOOM_VERSION || "1",
		resolve(v) {
			const k = Buffer.from(process.env["ZOOM_TEST_KEY_" + v] || "", "hex");
			if (k.length !== 32 || new Set(k).size < 12)
				throw new ServiceUnavailableException();
			return k;
		},
	};
}
function aad(c: ZoomConnection, v: string) {
	return Buffer.from(
		JSON.stringify([
			c.tenant,
			c.staff,
			c.id,
			c.generation,
			c.account,
			c.subject,
			v,
		]),
	);
}
export type Pair = {
	access_token: string;
	refresh_token: string;
	binding?: string;
};
export function seal(c: ZoomConnection, p: Pair, r = zoomRing()) {
	const keyVersion = r.current,
		iv = randomBytes(12),
		cipher = createCipheriv("aes-256-gcm", r.resolve(keyVersion), iv);
	cipher.setAAD(aad(c, keyVersion));
	const body = Buffer.concat([
		cipher.update(
			JSON.stringify({
				access_token: p.access_token,
				refresh_token: p.refresh_token,
				binding: p.binding,
			}),
		),
		cipher.final(),
	]);
	return {
		keyVersion,
		sealed: Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64"),
	};
}
export function open(
	c: ZoomConnection,
	k: ZoomCredential,
	r = zoomRing(),
): Pair {
	if (k.tenant !== c.tenant || k.id !== c.id || k.generation !== c.generation)
		throw new ServiceUnavailableException();
	const b = Buffer.from(k.sealed, "base64"),
		d = createDecipheriv(
			"aes-256-gcm",
			r.resolve(k.keyVersion),
			b.subarray(0, 12),
		);
	d.setAAD(aad(c, k.keyVersion));
	d.setAuthTag(b.subarray(12, 28));
	return JSON.parse(
		Buffer.concat([d.update(b.subarray(28)), d.final()]).toString(),
	);
}
