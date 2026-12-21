import { createHash, randomBytes } from "node:crypto";
import type { Request, Response } from "express";
import { ForbiddenException, UnauthorizedException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { prisma } from "./prisma";

export const secret = () => randomBytes(32).toString("hex");
export const hash = (v: string) => createHash("sha256").update(v).digest("hex");
const later = (minutes: number) => new Date(Date.now() + minutes * 60000);
const local = () => process.env.NODE_ENV === "test";
export function origin() {
	const u = new URL(process.env.APP_URL!);
	if (
		u.origin !== process.env.APP_URL ||
		!(u.protocol === "https:" || (local() && u.hostname === "127.0.0.1"))
	)
		throw new ForbiddenException();
	return u.origin;
}
export function csrf(req: Request) {
	if (
		req.get("origin") !== origin() ||
		req.get("x-manage") !== "1" ||
		!req.is("application/json")
	)
		throw new ForbiddenException();
}
const name = (key: string) => (local() ? "" : "__Host-") + "booking-" + key;
function cookie(req: Request, key: string) {
	const parts = (req.headers.cookie || "")
		.split(";")
		.map((p) => p.trim())
		.filter((p) => p.startsWith(name(key) + "="));
	const value = parts.length === 1 ? parts[0].split("=")[1] : "";
	return hash(/^[a-f0-9]{64}$/.test(value) ? value : "");
}
export function issue(
	res: Response,
	key: string,
	value: string,
	minutes: number,
) {
	res.cookie(name(key), value, {
		secure: !local(),
		httpOnly: true,
		sameSite: "lax",
		path: "/",
		maxAge: minutes * 60000,
	});
}
export const sessionKey = (req: Request) => cookie(req, "session");
export const validEmail = (s: unknown): s is string =>
	typeof s === "string" &&
	s.length <= 254 &&
	/^[a-zA-Z0-9._+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(s);
async function provider() {
	// Load ESM with Node 22 only when OIDC is enabled.
	const oidc: typeof import("openid-client") = require("openid-client");
	const issuer = new URL(process.env.OIDC_ISSUER!);
	const client = process.env.OIDC_CLIENT_ID;
	const key = process.env.OIDC_CLIENT_SECRET;
	const test = local() && issuer.hostname === "127.0.0.1";
	if (
		!client ||
		!key ||
		issuer.username ||
		issuer.password ||
		issuer.search ||
		issuer.hash ||
		(!test && issuer.protocol !== "https:")
	)
		throw new ForbiddenException();
	const cfg = await oidc.discovery(
		issuer,
		client,
		{ client_secret: key, id_token_signed_response_alg: "RS256" },
		undefined,
		{
			timeout: 8,
			execute: [
				...(test ? [oidc.allowInsecureRequests] : []),
				oidc.enableNonRepudiationChecks,
			],
		},
	);
	return {
		oidc,
		cfg,
		client,
		issuer: process.env.OIDC_ISSUER!,
		redirect_uri: origin() + "/manage/api/callback",
	};
}
export async function login(res: Response) {
	const { oidc, cfg, issuer, redirect_uri } = await provider();
	const verifier = oidc.randomPKCECodeVerifier(),
		state = oidc.randomState(),
		nonce = oidc.randomNonce(),
		key = secret();
	const url = oidc.buildAuthorizationUrl(cfg, {
		state,
		nonce,
		redirect_uri,
		scope: "openid email",
		code_challenge_method: "S256",
		code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
	});
	await prisma.customerSession.deleteMany({
		where: {
			OR: [{ expires: { lte: new Date() } }, { idle: { lte: new Date() } }],
		},
	});
	await prisma.loginAttempt.deleteMany({
		where: { expires: { lt: new Date() } },
	});
	await prisma.loginAttempt.create({
		data: {
			digest: hash(key),
			verifier,
			state,
			nonce,
			issuer,
			expires: later(5),
		},
	});
	issue(res, "login", key, 5);
	return { url: url.href };
}
export async function callback(req: Request, res: Response) {
	const attempt = await prisma.loginAttempt.delete({
		where: { digest: cookie(req, "login") },
	});
	issue(res, "login", "", 0);
	if (
		attempt.expires <= new Date() ||
		req.query.state !== attempt.state ||
		typeof req.query.code !== "string" ||
		attempt.issuer !== process.env.OIDC_ISSUER
	)
		throw new UnauthorizedException();
	const { oidc, cfg, issuer, client, redirect_uri } = await provider();
	const url = new URL(redirect_uri);
	url.search = req.originalUrl.split("?").slice(1).join("?");
	const result = await oidc.authorizationCodeGrant(cfg, url, {
		pkceCodeVerifier: attempt.verifier,
		expectedNonce: attempt.nonce,
		expectedState: attempt.state,
		idTokenExpected: true,
	});
	const c = result.claims();
	if (
		!c ||
		c.iss !== issuer ||
		!c.sub ||
		c.sub.length > 255 ||
		c.exp * 1000 <= Date.now() ||
		c.iat * 1000 > Date.now() + 30000 ||
		c.email_verified !== true ||
		!validEmail(c.email) ||
		(((Array.isArray(c.aud) && c.aud.length > 1) || c.azp !== undefined) &&
			c.azp !== client)
	)
		throw new UnauthorizedException();
	const sub = c.sub,
		email = c.email.toLowerCase(),
		value = secret();
	await prisma.$transaction(async (tx) => {
		await tx.customerSession.deleteMany({ where: { digest: sessionKey(req) } });
		const user = await tx.user.upsert({
			where: { issuer_sub: { issuer, sub } },
			create: { issuer, sub, email },
			update: { email },
		});
		if (!user.active) throw new UnauthorizedException();
		await tx.customerSession.create({
			data: {
				digest: hash(value),
				userId: user.id,
				authEpoch: user.authEpoch,
				expires: later(480),
				idle: later(30),
			},
		});
	});
	issue(res, "session", value, 480);
}
export async function authenticate(
	tx: Prisma.TransactionClient,
	digest: string,
) {
	await tx.$queryRaw`SELECT digest FROM customer_sessions WHERE digest=${digest} FOR UPDATE`;
	const s = await tx.customerSession.findUnique({ where: { digest } });
	if (!s) throw new UnauthorizedException();
	await tx.$queryRaw`SELECT id FROM customer_users WHERE id=${s.userId}::uuid FOR SHARE`;
	const user = await tx.user.findUniqueOrThrow({ where: { id: s.userId } });
	if (
		!user.active ||
		s.authEpoch !== user.authEpoch ||
		user.issuer !== process.env.OIDC_ISSUER ||
		s.expires <= new Date() ||
		s.idle <= new Date()
	)
		throw new UnauthorizedException();
	await tx.customerSession.update({
		where: { digest },
		data: { idle: later(30) },
	});
	return { user, digest, selected: s.tenantId, expires: s.expires };
}
