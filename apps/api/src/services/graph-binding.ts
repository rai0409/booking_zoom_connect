import { createHash, timingSafeEqual } from "node:crypto";
import { Prisma, WebhookJob } from "@prisma/client";
import { config } from "../config";
import { prisma } from "../prisma";

export const digest = (s: string) =>
	createHash("sha256").update(s).digest("hex");
export const application = () =>
	config.msClientId || (config.graphMock ? "mock" : "");
export const validId = (s: string) =>
	/^[a-zA-Z0-9_-][a-zA-Z0-9_.@+=~-]{0,511}$/.test(s);
export class InvalidBinding extends Error {}
export const collection = (mailbox: string) => "users/" + mailbox + "/events";
export const lifecycle = [
	"missed",
	"subscriptionRemoved",
	"reauthorizationRequired",
];
export function matches(hash: string, value: string) {
	return (
		/^[a-f0-9]{64}$/.test(hash) &&
		timingSafeEqual(Buffer.from(hash, "hex"), Buffer.from(digest(value), "hex"))
	);
}
export async function binding(
	subscription_id: string,
	tx: Prisma.TransactionClient = prisma,
	lock = false,
) {
	if (process.env.GRAPH_ENABLED === "0") return null;
	if (lock)
		await tx.$queryRaw`SELECT id FROM graph_subscriptions WHERE subscription_id=${subscription_id} FOR UPDATE`;
	const s = await tx.graphSubscription.findUnique({
		where: { subscription_id },
		include: { tenant: true, salesperson: true },
	});
	if (
		!s ||
		s.state !== "active" ||
		s.expires_at <= new Date() ||
		!s.secret_hash ||
		!s.directory ||
		!s.mailbox ||
		!s.application ||
		s.application !== application() ||
		s.directory !== s.tenant.m365_tenant_id ||
		s.tenant.status !== "active" ||
		s.salesperson.tenant_id !== s.tenant_id ||
		!s.salesperson.active ||
		s.salesperson.graph_paused ||
		s.tenant_epoch !== s.tenant.graph_epoch ||
		s.staff_epoch !== s.salesperson.graph_epoch ||
		s.mailbox !== s.salesperson.graph_user_id ||
		s.resource !== collection(s.mailbox) ||
		!validId(s.directory) ||
		!validId(s.mailbox)
	)
		return null;
	return {
		...s,
		secret_hash: s.secret_hash,
		directory: s.directory,
		mailbox: s.mailbox,
	};
}
export async function authorizeJob(
	job: WebhookJob,
	tx: Prisma.TransactionClient = prisma,
	lock = false,
) {
	const s = await binding(job.subscription_id, tx, lock);
	if (
		!s ||
		s.id !== job.binding_id ||
		s.tenant_id !== job.tenant_id ||
		s.salesperson_id !== job.salesperson_id ||
		!validId(job.resource_id) ||
		!["created", "updated", "deleted", ...lifecycle].includes(
			job.change_type,
		) ||
		JSON.stringify(job.payload) !== "{}"
	)
		throw new InvalidBinding();
	return s;
}
