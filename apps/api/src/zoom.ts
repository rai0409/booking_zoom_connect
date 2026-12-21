import { zoomOAuth, zoomClient, identityScope as scope } from "./zoom-oauth";
import { log, sent, complete, reconcile, dbNow } from "./zoom-operations";
import {
	Controller,
	HttpCode,
	ForbiddenException,
	Get,
	Post,
	Req,
	Res,
	RawBodyRequest,
	ServiceUnavailableException,
} from "@nestjs/common";
import type { Request, Response } from "express";
import { createHmac, timingSafeEqual } from "node:crypto";
import type { Prisma, ZoomConnection } from "@prisma/client";
import { authenticate, csrf, hash, secret, sessionKey } from "./customer-auth";
import { lockTenant, requireConnectionOwner } from "./customer.controller";
import { prisma as db } from "./prisma";
import { open, seal } from "./zoom-vault";
type Tx = Prisma.TransactionClient;
const include = { approval: true, credential: true } as const;
type Row = Prisma.ZoomConnectionGetPayload<{ include: typeof include }>;

function check(x: unknown): asserts x {
	if (!x) throw new ForbiddenException();
}
async function valid(tx: Tx, c: Row) {
	const a = c.approval;
	check(a);
	check(
		await tx.salesperson.findFirst({
			where: { tenant_id: c.tenant, id: c.staff, active: true },
		}),
	);
	for (const [id, version, owner] of [
		[a.owner, a.ownerVersion, true],
		[a.person, a.personVersion, false],
	] as const)
		check(
			await tx.membership.findFirst({
				where: {
					tenantId: c.tenant,
					userId: id,
					active: true,
					version,
					user: { active: true },
					...(owner ? { role: "OWNER" as const } : {}),
				},
			}),
		);
	return a;
}
// R2 credentials authenticate the old identifiers as AAD. Read both
// representations until the next successful seal upgrades each row.
function identifiers(kind: "account" | "subject", value: string) {
	check(value && !value.startsWith("sha256:"));
	return ["sha256:" + hash(kind + ":" + value), value];
}

async function save(
	tx: Tx,
	c: Row,
	v: Awaited<ReturnType<ReturnType<typeof zoomOAuth>["exchange"]>>,
	status: string,
) {
	const subjects = identifiers("subject", v.subject);
	const accounts = identifiers("account", v.account);
	check(
		!c.subject ||
			(subjects.includes(c.subject) &&
				c.account &&
				accounts.includes(c.account)),
	);
	await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtext(${accounts[0]}))`;
	check(
		!(await tx.zoomConnection.findFirst({
			where: {
				OR: [
					{ subject: { in: subjects }, id: { not: c.id } },
					{ account: { in: accounts }, tenant: { not: c.tenant } },
					{ tenant: c.tenant, account: { notIn: accounts } },
				],
			},
		})),
	);
	const updated = await tx.zoomConnection.update({
		where: { id: c.id },
		data: { account: accounts[0], subject: subjects[0], status, lease: null },
	});
	const data = {
		...seal(updated, v.p),
		generation: c.generation,
		expires: v.expires,
		scope,
	};
	await tx.zoomCredential.upsert({
		where: { id: c.id },
		create: { tenant: c.tenant, id: c.id, ...data },
		update: data,
	});
	await log(tx, c, status);
}
async function person(tx: Tx, digest: string, tenant: string, staff: string) {
	const { user, selected, expires } = await authenticate(tx, digest);
	check(selected === tenant);
	await lockTenant(tx, tenant);
	check(expires > new Date());
	const c = await tx.zoomConnection.findUnique({
		where: { tenant_staff: { tenant, staff } },
		include,
	});
	check(c);
	check((await valid(tx, c)).person === user.id);
	return c;
}
async function finish(req: Request) {
	const { state, code } = req.query,
		digest = sessionKey(req);
	check(
		req.method === "GET" &&
			typeof state === "string" &&
			typeof code === "string" &&
			code,
	);
	const oauth = zoomOAuth();
	const f = await db.$transaction(async (tx) => {
		const flow = await tx.zoomOAuthTransaction.findUniqueOrThrow({
			where: { digest: hash(state) },
			include: { connection: true },
		});
		const version = oauth.resume(digest, flow.session);
		const c = await person(tx, digest, flow.tenant, flow.connection.staff);
		check(
			c.generation === flow.generation &&
				flow.expires > new Date() &&
				c.status === "PENDING",
		);
		await tx.zoomOAuthTransaction.delete({ where: { digest: flow.digest } });
		const active = await tx.zoomConnection.update({
			where: { id: c.id },
			data: {
				status: "EXCHANGING",
				lease: new Date(+(await dbNow(tx)) + 30000),
				fence: { increment: 1 },
			},
		});
		return {
			...flow,
			version,
			active,
			operation: await sent(tx, active, "ISSUE"),
		};
	});
	try {
		const v = await oauth.exchange(code, state, f.version);
		await db.$transaction(async (tx) => {
			const c = await person(tx, digest, f.tenant, f.connection.staff);
			check(
				c.id === f.id &&
					c.generation === f.generation &&
					c.status === "EXCHANGING" &&
					c.fence === f.active.fence &&
					c.lease &&
					c.lease > (await dbNow(tx)) &&
					f.expires > new Date(),
			);
			await save(tx, c, v, "REVIEW");
			await complete(tx, c, f.operation, "SAVED");
		});
	} catch {
		await unknown(f.active, f.operation);
		throw new ServiceUnavailableException();
	}
}

async function stop(tx: Tx, c: Row, actor: string, status: string) {
	await tx.zoomCredential.deleteMany({ where: { id: c.id } });
	const next = await tx.zoomConnection.update({
		where: { id: c.id },
		data: { status, generation: { increment: 1 }, lease: null },
	});
	await log(tx, next, status, actor);
	return next;
}

async function unknown(active: ZoomConnection, operation: string) {
	await db.$transaction(async (tx) => {
		await lockTenant(tx, active.tenant);
		await complete(tx, active, operation, "UNKNOWN");
		const { id, generation, fence, status } = active;
		const row = await tx.zoomConnection.findFirst({
			where: { id, generation, fence, status },
			include,
		});
		if (row && (status === "EXCHANGING" || status === "REFRESHING"))
			await stop(tx, row, "worker", "REAUTH_REQUIRED");
	});
}
@Controller("v1/customer")
export class ZoomController {
	@Get("zoom-return")
	async callback(@Req() req: Request, @Res() res: Response) {
		try {
			await finish(req);
			res.redirect(303, "/manage");
		} catch {
			res.redirect(303, "/manage?error=zoom");
		}
	}
	@Post("zoom")
	async command(@Req() req: Request) {
		csrf(req);

		const { tenant, staff, op, userId, generation } = req.body,
			digest = sessionKey(req);
		check(typeof tenant === "string" && typeof staff === "string");
		if (op === "start") {
			const oauth = zoomOAuth();
			return db.$transaction(async (tx) => {
				const c = await person(tx, digest, tenant, staff);
				check(["PENDING", "REAUTH_REQUIRED"].includes(c.status));
				const state = secret();
				await stop(tx, c, c.approval!.person, "PENDING");
				await tx.zoomOAuthTransaction.create({
					data: {
						digest: hash(state),
						session: oauth.session(digest),
						tenant,
						id: c.id,
						generation: c.generation + 1,
						expires: new Date(Date.now() + 300000),
					},
				});
				return { url: oauth.authorize(state) };
			});
		}
		const result = await db.$transaction(async (tx) => {
			const { user, selected, expires } = await authenticate(tx, digest);
			check(selected === tenant);
			await lockTenant(tx, tenant);
			check(expires > new Date());
			const member = await tx.membership.findFirst({
				where: { tenantId: tenant, userId: user.id, active: true },
			});
			check(member);
			check(
				await tx.salesperson.findFirst({
					where: { tenant_id: tenant, id: staff, active: true },
				}),
			);
			const where = { tenant_staff: { tenant, staff } };
			const c = await tx.zoomConnection.findUnique({ where, include });
			if (op === "status") {
				const mine =
					c?.approval?.person === user.id &&
					c.approval.personVersion === member.version &&
					!["DISCONNECTED", "REVOKE_PENDING"].includes(c.status);
				check(member.role === "OWNER" || mine);
				return {
					status: c?.status || "未設定",
					connectionId: c?.id,
					evidenceId:
						c?.status === "REVOKE_PENDING"
							? (
									await tx.zoomOperation.findFirst({
										where: {
											connectionId: c.id,
											generation: c.generation,
											kind: "EVIDENCE",
											outcome: "VERIFIED",
										},
										select: { id: true },
									})
								)?.id
							: undefined,
					mine,
					generation: c?.generation,
					host: c?.subject ? hash(c.subject).slice(-8) : undefined,
				};
			}
			await requireConnectionOwner(tx, digest, tenant);
			if (op === "approve") {
				zoomOAuth();
				check(
					typeof userId === "string" &&
						generation === c?.generation &&
						(!c ||
							["PENDING", "DISCONNECTED", "REAUTH_REQUIRED"].includes(
								c.status,
							)),
				);
				const [o, p] = await Promise.all(
					[user.id, userId].map((id) =>
						tx.membership.findFirst({
							where: {
								tenantId: tenant,
								userId: id,
								active: true,
								user: { active: true },
							},
						}),
					),
				);
				check(o && p);
				const row = await tx.zoomConnection.upsert({
					where,
					create: { tenant, staff },
					update: { generation: { increment: 1 }, status: "PENDING" },
				});
				const data = {
					owner: user.id,
					ownerVersion: o.version,
					person: userId,
					personVersion: p.version,
				};
				await tx.zoomHostApproval.upsert({
					where: { id: row.id },
					create: { id: row.id, tenant, ...data },
					update: data,
				});
				await log(tx, row, op, user.id);
				return { status: "PENDING" };
			}
			check(c && c.generation === generation);
			if (op === "activate") {
				await valid(tx, c);
				check(c.status === "REVIEW" && c.credential);
				zoomOAuth().verify(open(c, c.credential));
				await tx.zoomConnection.update({
					where: { id: c.id },
					data: { status: "CONNECTED" },
				});
				await log(tx, c, op, user.id);
				return { status: "CONNECTED" };
			}
			if (op === "confirmRevocation") {
				check(req.body.connectionId === c.id && !c.credential);
				return reconcile(tx, c, user.id, req.body.evidenceId);
			}
			check(
				op === "disconnect" &&
					!["DISCONNECTED", "REVOKE_PENDING"].includes(c.status),
			);
			await tx.zoomHostApproval.deleteMany({ where: { id: c.id, tenant } });
			const uncertain =
				["EXCHANGING", "REFRESHING", "SUSPENDED"].includes(c.status) ||
				!!(await tx.zoomOperation.count({
					where: { connectionId: c.id, outcome: { in: ["SENT", "UNKNOWN"] } },
				}));
			const next = await stop(
				tx,
				c,
				user.id,
				c.credential || uncertain ? "REVOKE_PENDING" : "DISCONNECTED",
			);
			if (!c.credential) return { status: next.status };
			return {
				revoke: c,
				next,
				uncertain,
				operation: await sent(tx, next, "REVOKE"),
			};
		});
		if (!("revoke" in result) || !result.revoke) return result;
		const { revoke: c, next, uncertain, operation } = result;
		try {
			await zoomOAuth().revoke(open(c, c.credential!));
			return await db.$transaction(async (tx) => {
				await lockTenant(tx, c.tenant);
				check(
					await tx.zoomConnection.findFirst({
						where: {
							id: c.id,
							generation: next.generation,
							status: "REVOKE_PENDING",
						},
					}),
				);
				await complete(tx, next, operation, "CONFIRMED");
				if (uncertain) return { status: "REVOKE_PENDING" };
				await tx.zoomConnection.update({
					where: { id: c.id },
					data: { status: "DISCONNECTED" },
				});
				await log(tx, next, "revoked");
				return { status: "DISCONNECTED" };
			});
		} catch {
			await unknown(next, operation);
			return { status: "REVOKE_PENDING" };
		}
	}
	@Post("zoom-event")
	@HttpCode(200)
	async event(@Req() req: RawBodyRequest<Request>) {
		const key = process.env.ZOOM_EVENT_SECRET,
			t = req.get("x-zm-request-timestamp"),
			sig = req.get("x-zm-signature");
		check(
			key &&
				key.length >= 32 &&
				t &&
				Math.abs(Date.now() - Number(t) * 1000) < 300000 &&
				sig &&
				req.rawBody,
		);
		const mac = (s: string) =>
			createHmac("sha256", key).update(s).digest("hex");
		const expected = Buffer.from(
			"v0=" + mac("v0:" + t + ":" + req.rawBody.toString()),
		);
		check(
			Buffer.byteLength(sig) === expected.length &&
				timingSafeEqual(Buffer.from(sig), expected),
		);
		const { event, payload } = req.body;
		if (event === "endpoint.url_validation")
			return {
				plainToken: payload.plainToken,
				encryptedToken: mac(payload.plainToken),
			};
		check(
			event === "app_deauthorized" &&
				payload.client_id === zoomClient().client_id &&
				typeof payload.user_id === "string" &&
				typeof payload.account_id === "string",
		);
		const c = await db.zoomConnection.findFirst({
			where: { subject: { in: identifiers("subject", payload.user_id) } },
		});
		if (c)
			await db.$transaction(async (tx) => {
				await lockTenant(tx, c.tenant);
				const row = await tx.zoomConnection.findUniqueOrThrow({
					where: { id: c.id },
					include,
				});
				if (
					!row.account ||
					!identifiers("account", payload.account_id).includes(row.account)
				)
					return;
				if (
					!(
						await tx.idempotencyKey.createMany({
							data: [
								{
									tenant_id: c.tenant,
									scope: "zoom_event",
									key: hash(req.rawBody!.toString()),
								},
							],
							skipDuplicates: true,
						})
					).count
				)
					return;
				// The provider does not bind the notification to our consent generation.
				// Keep generation and ciphertext together; status fences late writers.
				if (
					!["DISCONNECTED", "SUSPENDED", "REVOKE_PENDING"].includes(row.status)
				) {
					await tx.zoomConnection.update({
						where: { id: row.id },
						data: { status: "SUSPENDED", lease: null },
					});
					await log(tx, row, "SUSPENDED", "event");
				} else await log(tx, row, "event_received", "event");
			});
		return { ok: true };
	}
}

export async function recoverExpired(tx: Tx, c: Row) {
	if (
		!["REFRESHING", "EXCHANGING"].includes(c.status) ||
		!c.lease ||
		c.lease > (await dbNow(tx))
	)
		return false;
	const op = await tx.zoomOperation.findFirst({
		where: {
			connectionId: c.id,
			generation: c.generation,
			fence: c.fence,
			outcome: "SENT",
		},
	});
	if (op) await complete(tx, c, op.id, "UNKNOWN");
	await stop(tx, c, "worker", "REAUTH_REQUIRED");
	return true;
}

// Claim under tenant lock. A timed out request may already have rotated the token.
export async function refresh(tenant: string, id: string, generation: number) {
	const claim = await db.$transaction(async (tx) => {
		await lockTenant(tx, tenant);
		const c = await tx.zoomConnection.findFirstOrThrow({
			where: { tenant, id, generation },
			include,
		});
		if (await recoverExpired(tx, c)) return { refused: true } as const;
		await valid(tx, c);
		check(
			c.status === "CONNECTED" &&
				c.credential &&
				c.credential.generation === c.generation,
		);
		try {
			zoomOAuth().verify(open(c, c.credential));
		} catch {
			await tx.zoomConnection.update({
				where: { id: c.id },
				data: { status: "SUSPENDED" },
			});
			await log(tx, c, "vault_refused", "worker");
			return { refused: true } as const;
		}
		if (c.credential.expires > new Date()) return null;
		const active = await tx.zoomConnection.update({
			where: { id },
			data: {
				status: "REFRESHING",
				lease: new Date(+(await dbNow(tx)) + 30000),
				fence: { increment: 1 },
			},
		});
		await log(tx, active, "claimed");
		return {
			fence: active.fence,
			c,
			active,
			operation: await sent(tx, active, "REFRESH"),
		};
	});
	if (!claim) return;
	if ("refused" in claim) throw new ServiceUnavailableException();
	const where = {
		id,
		tenant,
		generation,
		fence: claim.fence,
		status: "REFRESHING",
	};
	try {
		const v = await zoomOAuth().refresh(open(claim.c, claim.c.credential!));
		await db.$transaction(async (tx) => {
			await lockTenant(tx, tenant);
			const row = await tx.zoomConnection.findFirstOrThrow({ where, include });
			await valid(tx, row);
			check(row.lease && row.lease > (await dbNow(tx)));
			await save(tx, row, v, "CONNECTED");
			await complete(tx, row, claim.operation, "SAVED");
		});
	} catch {
		await unknown(claim.active, claim.operation);
		throw new ServiceUnavailableException();
	}
}
export async function rekey(tenant: string, id: string) {
	await db.$transaction(async (tx) => {
		await lockTenant(tx, tenant);
		const c = await tx.zoomConnection.findFirstOrThrow({
			where: { tenant, id, status: "CONNECTED" },
			include,
		});
		check(c.credential);
		await tx.zoomCredential.update({
			where: { id },
			data: seal(c, open(c, c.credential)),
		});
		await log(tx, c, "rekey");
	});
}
export type MeetingRequest = {
	tenant: string;
	id: string;
	generation: number;
	staff: string;
	booking: string;
	operation: "write" | "update" | "delete";
};
export async function authorizeMeeting(q: MeetingRequest) {
	check(
		await db.booking.findFirst({
			where: { id: q.booking, tenant_id: q.tenant, salesperson_id: q.staff },
		}),
	);
	check(
		await db.zoomConnection.findFirst({
			where: {
				id: q.id,
				staff: q.staff,
				tenant: q.tenant,
				generation: q.generation,
			},
		}),
	);
	await refresh(q.tenant, q.id, q.generation);
	return db.$transaction(async (tx) => {
		await lockTenant(tx, q.tenant);
		const c = await tx.zoomConnection.findFirstOrThrow({
			where: {
				tenant: q.tenant,
				id: q.id,
				generation: q.generation,
				staff: q.staff,
				status: "CONNECTED",
			},
			include,
		});
		await valid(tx, c);
		check(
			c.credential &&
				c.credential.expires > new Date() &&
				c.credential.scope
					.split(" ")
					.includes("meeting:" + q.operation + ":meeting"),
		);
		check(
			await tx.booking.findFirst({
				where: { id: q.booking, tenant_id: q.tenant, salesperson_id: q.staff },
			}),
		);
		return { generation: c.generation };
	});
}
