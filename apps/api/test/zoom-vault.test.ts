import { randomBytes, randomUUID } from "node:crypto";
import type { ZoomConnection, ZoomCredential } from "@prisma/client";
import type { KeyRing } from "../src/zoom-vault";

const original = process.env;
const connection: ZoomConnection = {
	id: randomUUID(),
	tenant: randomUUID(),
	staff: randomUUID(),
	generation: 3,
	fence: 4,
	account: randomUUID(),
	subject: randomUUID(),
	status: "CONNECTED",
	lease: null,
};
const pair = { access_token: randomUUID(), refresh_token: randomUUID() };
const keys = new Map([
	["one", randomBytes(32)],
	["two", randomBytes(32)],
]);
function kms(current: string): KeyRing {
	return {
		current,
		resolve(v) {
			const k = keys.get(v);
			if (!k) throw Error("provider detail");
			return k;
		},
	};
}
function vault(): typeof import("../src/zoom-vault") {
	return require("../src/zoom-vault");
}
function backup(): ZoomCredential {
	const { tenant, id, generation } = connection;
	return {
		tenant,
		id,
		generation,
		expires: new Date(),
		scope: "user:read:user",
		...vault().seal(connection, pair, kms("one")),
	};
}
beforeEach(() => {
	jest.resetModules();
	process.env = {
		...original,
		NODE_ENV: "production",
		ZOOM_PUBLIC_ID: randomUUID(),
		ZOOM_MOCK: "true",
		ZOOM_TEST_KEY_1: randomBytes(32).toString("hex"),
	};
});
afterEach(() => {
	process.env = original;
});
test("production never falls through to mock key material", async () => {
	await expect(vault().initializeZoomKeys()).rejects.toThrow();
	expect(() => vault().zoomRing()).toThrow();
});
test("disabled application can start with no key and cannot encrypt", async () => {
	delete process.env.ZOOM_PUBLIC_ID;
	await vault().initializeZoomKeys();
	expect(() => vault().seal(connection, pair)).toThrow();
});
test("unavailable KMS does not forward details", async () => {
	await expect(
		vault().initializeZoomKeys(async () => kms("missing")),
	).rejects.toThrow("Service Unavailable");
	expect(() => vault().zoomRing()).toThrow();
});
test("reject weak and short keys", () => {
	for (const key of [Buffer.alloc(32), randomBytes(16)])
		expect(() =>
			vault().installZoomKeys({ current: "one", resolve: () => key }),
		).toThrow();
});
test("bootstrap pins the current version and is single-use", async () => {
	await vault().initializeZoomKeys(async () => kms("two"));
	expect(vault().zoomRing().current).toBe("two");
	expect(() => vault().installZoomKeys(kms("one"))).toThrow();
});
test("restore with both versions then retire the old key", async () => {
	const old = backup();
	await vault().initializeZoomKeys(async () => kms("two"));
	const refreshed = {
		...old,
		...vault().seal(connection, vault().open(connection, old)),
	};
	expect(refreshed.keyVersion).toBe("two");
	expect(refreshed.sealed !== old.sealed).toBe(true);
	const first = keys.get("one")!;
	keys.delete("one");
	try {
		expect(() => vault().open(connection, old)).toThrow();
		expect(
			vault().open(connection, refreshed).access_token === pair.access_token,
		).toBe(true);
	} finally {
		keys.set("one", first);
	}
});
test("a missing, weak or substituted historical version cannot recover ciphertext", async () => {
	const old = backup();
	await vault().initializeZoomKeys(async () => ({
		current: "two",
		resolve: (v) => (v === "two" ? keys.get("two")! : Buffer.alloc(32)),
	}));
	expect(() => vault().open(connection, old)).toThrow();
	expect(() =>
		vault().open(connection, { ...old, keyVersion: "two" }),
	).toThrow();
});
test("backup is bound to the credential and connection generation", () => {
	const old = backup();
	for (const invalid of [
		{ generation: 2 },
		{ id: randomUUID() },
		{ tenant: randomUUID() },
	])
		expect(() =>
			vault().open(connection, { ...old, ...invalid }, kms("one")),
		).toThrow();
	for (const invalid of [
		{ staff: randomUUID() },
		{ subject: randomUUID() },
		{ account: randomUUID() },
	])
		expect(() =>
			vault().open({ ...connection, ...invalid }, old, kms("one")),
		).toThrow();
});
