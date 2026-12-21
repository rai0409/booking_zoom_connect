import {
	Controller,
	Post,
	Get,
	Req,
	Res,
	ForbiddenException,
	ConflictException,
	BadRequestException,
	ServiceUnavailableException,
	HttpException,
	Header,
} from "@nestjs/common";
import type { Request, Response } from "express";
import { CustomerRole, Prisma, User } from "@prisma/client";
import { prisma } from "./prisma";
import {
	authenticate,
	callback,
	csrf,
	hash,
	issue,
	login,
	origin,
	secret,
	sessionKey,
	validEmail,
} from "./customer-auth";
import { GraphMailSender } from "./mail/graph-mail-sender";

type Tx = Prisma.TransactionClient;
const tenantSelect = { id: true, name: true, slug: true };
const deny = (): never => {
	throw new ForbiddenException();
};
const uuid = (s: unknown): string =>
	typeof s === "string" && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(s)
		? s
		: deny();
const mayCreate = (u: User) =>
	(process.env.CUSTOMER_CREATORS || "")
		.split(",")
		.includes(hash(JSON.stringify([u.issuer, u.sub])));
export async function lockTenant(tx: Tx, tenantId: string) {
	await tx.$queryRaw`SELECT id FROM tenants WHERE id=${tenantId}::uuid FOR UPDATE`;
	const tenant = await tx.tenant.findFirst({
		where: { id: tenantId, status: "active" },
		select: tenantSelect,
	});
	return tenant ?? deny();
}
function audit(
	tx: Tx,
	tenant_id: string,
	actor_id: string,
	action: string,
	target_id: string,
) {
	return tx.auditLog.create({
		data: {
			tenant_id,
			actor_id,
			actor_type: "customer_user",
			action: "customer_" + action,
			target_id,
			target_type: "organization_access",
			created_at_utc: new Date(),
		},
	});
}
export async function bootstrapOwner(
	tenantId: string,
	userId: string,
	approval: string,
) {
	if (!/^[A-Z][A-Z0-9-]{2,63}$/.test(approval)) deny();
	await prisma.$transaction(async (tx) => {
		await lockTenant(tx, uuid(tenantId));
		if (await tx.membership.count({ where: { tenantId } })) deny();
		const user = await tx.user.findFirst({
			where: {
				id: uuid(userId),
				active: true,
				issuer: process.env.OIDC_ISSUER,
			},
		});
		if (!user || !process.env.OIDC_ISSUER) deny();
		await tx.membership.create({ data: { tenantId, userId, role: "OWNER" } });
		await tx.auditLog.create({
			data: {
				tenant_id: tenantId,
				actor_id: approval,
				actor_type: "operator",
				action: "bootstrap_owner",
				target_id: userId,
				target_type: "membership",
				created_at_utc: new Date(),
			},
		});
	});
}
export interface ConnectionGrant {
	tenantId: string;
	userId: string;
	version: number;
	role: "OWNER";
}
export async function requireConnectionOwner(
	tx: Tx,
	digest: string,
	tenantId: string,
	prior?: ConnectionGrant,
): Promise<ConnectionGrant> {
	const { user, selected } = await authenticate(tx, digest);
	if (selected !== tenantId) deny();
	await lockTenant(tx, uuid(tenantId));
	const m = await tx.membership.findFirst({
		where: { tenantId, userId: user.id, active: true, role: "OWNER" },
	});
	if (
		!m ||
		(prior &&
			(prior.userId !== user.id ||
				prior.tenantId !== tenantId ||
				prior.version !== m.version ||
				prior.role !== "OWNER"))
	)
		return deny();
	return { tenantId, userId: user.id, version: m.version, role: "OWNER" };
}
const fields: Record<string, string[]> = {
	create: ["name", "slug"],
	select: ["tenantId"],
	dashboard: ["tenantId"],
	invite: ["tenantId", "email", "role"],
	revoke: ["tenantId", "id"],
	accept: ["code"],
	role: ["tenantId", "userId", "role"],
	remove: ["tenantId", "userId"],
	rename: ["tenantId", "name"],
	booking: ["tenantId", "id"],
	staff: ["tenantId", "id"],
};
function organizationName(value: unknown) {
	if (typeof value !== "string" || !value.trim() || value.length > 80)
		throw new BadRequestException();
	return value.trim();
}
const bookingSelect = {
	id: true,
	status: true,
	start_at_utc: true,
	end_at_utc: true,
};
const staffSelect = { id: true, display_name: true };
@Controller("v1/customer")
export class CustomerController {
	@Post("login")
	async start(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
		csrf(req);
		try {
			return await login(res);
		} catch {
			throw new ServiceUnavailableException();
		}
	}
	@Get("callback")
	async finish(@Req() req: Request, @Res() res: Response) {
		res.set("Referrer-Policy", "no-referrer");
		try {
			await callback(req, res);
			return res.redirect(303, "/manage");
		} catch {
			return res.redirect(303, "/manage?error=login");
		}
	}
	@Post("logout")
	async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
		csrf(req);
		await prisma.customerSession.deleteMany({
			where: { digest: sessionKey(req) },
		});
		issue(res, "session", "", 0);
		issue(res, "login", "", 0);
		return { ok: true };
	}
	@Get("me")
	@Header("Cache-Control", "private, no-store")
	me(@Req() req: Request) {
		return prisma.$transaction(async (tx) => {
			const { user, selected } = await authenticate(tx, sessionKey(req));
			const organizations = await tx.membership.findMany({
				where: { userId: user.id, active: true, tenant: { status: "active" } },
				select: { tenant: { select: tenantSelect }, role: true },
			});
			return {
				organizations,
				selected: organizations.some((o) => o.tenant.id === selected)
					? selected
					: null,
				canCreate: mayCreate(user),
			};
		});
	}
	@Post("command")
	async command(@Req() req: Request) {
		csrf(req);
		const b = req.body;
		if (
			!b ||
			typeof b.op !== "string" ||
			!Object.prototype.hasOwnProperty.call(fields, b.op) ||
			Object.keys(req.query).length ||
			Object.keys(b).some((k) => k !== "op" && !fields[b.op].includes(k)) ||
			fields[b.op].some((k) => typeof b[k] !== "string")
		)
			throw new BadRequestException();
		let delivery: { to: string; code: string } | undefined;
		try {
			const result = await prisma.$transaction(async (tx) => {
				const { user, digest, selected, expires } = await authenticate(
					tx,
					sessionKey(req),
				);
				const op: string = b.op;
				const select = async (tenantId: string) => {
					await tx.customerSession.update({
						where: { digest },
						data: { tenantId },
					});
					return { ok: true };
				};
				if (op === "create") {
					if (!mayCreate(user)) deny();
					if (
						!/^[a-z0-9][a-z0-9-]{2,48}$/.test(b.slug) ||
						["manage", "api", "public"].includes(b.slug)
					)
						throw new BadRequestException();
					const tenant = await tx.tenant.create({
						data: {
							name: organizationName(b.name),
							slug: b.slug,
							status: "active",
							memberships: { create: { userId: user.id, role: "OWNER" } },
						},
					});
					await audit(tx, tenant.id, user.id, op, tenant.id);
					return select(tenant.id);
				}
				if (op === "accept") {
					const key = hash(b.code);
					const found = await tx.invitation.findUnique({
						where: { digest: key },
						select: { tenantId: true },
					});
					if (!found) return deny();
					const { tenantId } = found;
					await lockTenant(tx, tenantId);
					if (expires <= new Date()) deny();
					const inv = await tx.invitation.findFirst({
						where: {
							tenantId,
							digest: key,
							used: null,
							revoked: null,
							expires: { gt: new Date() },
							email: user.email,
						},
						include: { creator: { include: { user: true } } },
					});
					if (
						!inv ||
						!inv.creator.active ||
						!inv.creator.user.active ||
						inv.creator.version !== inv.creatorVersion ||
						!(
							inv.creator.role === "OWNER" ||
							(inv.creator.role === "ADMIN" && inv.role === "MEMBER")
						)
					)
						return deny();
					const userId = user.id;
					const old = await tx.membership.findUnique({
						where: { tenantId_userId: { tenantId, userId } },
					});
					if (old?.active) throw new ConflictException();
					await tx.invitation.update({
						where: { id: inv.id },
						data: { used: new Date() },
					});
					await tx.membership.upsert({
						where: { tenantId_userId: { tenantId, userId } },
						create: { tenantId, userId, role: inv.role },
						update: { active: true, role: inv.role, version: { increment: 1 } },
					});
					await audit(tx, tenantId, user.id, op, inv.id);
					return select(tenantId);
				}
				const tenantId = uuid(b.tenantId);
				if (op !== "select" && selected !== tenantId) deny();
				const tenant = await lockTenant(tx, tenantId);
				if (expires <= new Date()) deny();
				const m = await tx.membership.findFirst({
					where: { tenantId, userId: user.id, active: true },
				});
				if (!m) return deny();
				if (op === "select") return select(tenantId);
				const owner = m.role === "OWNER",
					admin = owner || m.role === "ADMIN";
				if (op === "dashboard") {
					const members = await tx.membership.findMany({
						where: { tenantId, active: true },
						select: {
							userId: true,
							role: true,
							user: { select: { email: true } },
						},
					});
					const invitations = admin
						? await tx.invitation.findMany({
								where: {
									tenantId,
									used: null,
									revoked: null,
									...(!owner ? { creatorId: user.id } : {}),
								},
								select: { id: true, email: true, expires: true },
							})
						: [];
					const bookings = admin
						? await tx.booking.findMany({
								where: { tenant_id: tenantId },
								select: bookingSelect,
								orderBy: { start_at_utc: "desc" },
								take: 50,
							})
						: [];
					const ownHost = owner ? null : await tx.zoomConnection.findFirst({
						where: {
							tenant: tenantId,
							status: { notIn: ["DISCONNECTED","REVOKE_PENDING"] },
							approval: { person: user.id, personVersion: m.version },
						},
						select: { staff: true },
					});
					const staff = await tx.salesperson.findMany({
						where: { tenant_id: tenantId, active: true },
						select: staffSelect,
					});
					return {
						tenant,
						role: m.role,
						members,
						invitations,
						bookings,
						staff: staff.map(s => ({ ...s, canViewZoom: owner || s.id === ownHost?.staff })),
					};
				}
				if (op === "staff")
					return (
						(await tx.salesperson.findFirst({
							where: { tenant_id: tenantId, id: uuid(b.id), active: true },
							select: staffSelect,
						})) ?? deny()
					);
				if (!admin) deny();
				if (op === "booking")
					return (
						(await tx.booking.findFirst({
							where: { tenant_id: tenantId, id: uuid(b.id) },
							select: bookingSelect,
						})) ?? deny()
					);
				if (op === "rename") {
					await tx.tenant.update({
						where: { id: tenantId },
						data: { name: organizationName(b.name) },
					});
					await audit(tx, tenantId, user.id, op, tenantId);
				} else if (op === "invite") {
					if (
						!validEmail(b.email) ||
						!(b.role === "MEMBER" || (owner && b.role === "ADMIN"))
					)
						deny();
					const email = b.email.toLowerCase(),
						code = secret();
					const where = { tenantId, email, revoked: null, used: null };
					if (
						!owner &&
						(await tx.invitation.count({
							where: { ...where, creatorId: { not: user.id } },
						}))
					)
						deny();
					await tx.invitation.updateMany({
						where,
						data: { revoked: new Date() },
					});
					const inv = await tx.invitation.create({
						data: {
							tenantId,
							email,
							role: b.role,
							digest: hash(code),
							creatorId: user.id,
							creatorVersion: m.version,
							expires: new Date(Date.now() + 86400000),
						},
					});
					delivery = { to: email, code };
					await audit(tx, tenantId, user.id, op, inv.id);
				} else if (op === "revoke") {
					const id = uuid(b.id);
					if (
						!(
							await tx.invitation.updateMany({
								where: {
									id,
									tenantId,
									used: null,
									revoked: null,
									...(!owner ? { creatorId: user.id } : {}),
								},
								data: { revoked: new Date() },
							})
						).count
					)
						deny();
					await audit(tx, tenantId, user.id, op, id);
				} else if (owner && (op === "role" || op === "remove")) {
					const userId = uuid(b.userId);
					const target = await tx.membership.findFirst({
						where: { tenantId, userId, active: true, user: { active: true } },
					});
					if (
						!target ||
						(op === "role" && !Object.values(CustomerRole).includes(b.role))
					)
						deny();
					if (
						target?.role === "OWNER" &&
						(await tx.membership.count({
							where: {
								tenantId,
								active: true,
								role: "OWNER",
								user: { active: true },
							},
						})) <= 1
					)
						throw new ConflictException();
					await tx.membership.update({
						where: { tenantId_userId: { tenantId, userId } },
						data: {
							version: { increment: 1 },
							...(op === "remove" ? { active: false } : { role: b.role }),
						},
					});
					await tx.invitation.updateMany({
						where: { tenantId, creatorId: userId, used: null, revoked: null },
						data: { revoked: new Date() },
					});
					await audit(tx, tenantId, user.id, op, userId);
				} else deny();
				return { ok: true };
			});
			if (delivery) await this.deliver(delivery);
			return result;
		} catch (e) {
			if (e instanceof HttpException) throw e;
			if (
				e instanceof Prisma.PrismaClientKnownRequestError &&
				["P2002", "P2034"].includes(e.code)
			)
				throw new ConflictException();
			throw new ServiceUnavailableException();
		}
	}
	private async deliver({ to, code }: { to: string; code: string }) {
		try {
			const directory = process.env.INVITATION_MAIL_DIRECTORY;
			if (!directory) throw new Error();
			await new GraphMailSender().send({
				m365TenantId: directory,
				to,
				subject: "組織への招待",
				body:
					origin() +
					"/manage\nログイン後に招待コードを入力してください（24時間有効）。\n" +
					code,
			});
		} catch {
			await prisma.invitation.updateMany({
				where: { digest: hash(code), used: null },
				data: { revoked: new Date() },
			});
			throw new ServiceUnavailableException();
		}
	}
}
