import { Injectable } from "@nestjs/common";
import { Interval } from "@nestjs/schedule";
import { prisma } from "../prisma";
import { GraphClient, GraphFailure } from "../clients/graph.client";
import { randomSecret } from "../utils/crypto";
import { config } from "../config";
import { log } from "../utils/logger";
import {
	application,
	binding,
	collection,
	digest,
	validId,
	InvalidBinding,
} from "./graph-binding";
import { slotTransaction } from "./slot-lock";

@Injectable()
export class GraphSubscriptionWorker {
	private graph = new GraphClient();
	private running = false;

	@Interval(60000)
	async ensureSubscriptions() {
		if (
			config.graphMock ||
			this.running ||
			process.env.GRAPH_SUBSCRIPTION_WORKER_ENABLED === "0" ||
			process.env.GRAPH_ENABLED === "0"
		)
			return;
		this.running = true;
		try {
			await this.runOnce();
		} catch {
			log("warn", "graph_subscription_sync_failed");
		} finally {
			this.running = false;
		}
	}

	async runOnce() {
		if (process.env.GRAPH_ENABLED === "0") throw new InvalidBinding();
		const people = await prisma.salesperson.findMany({ select: { id: true } });
		let failures = 0;
		for (const p of people) {
			try {
				await this.sync(p.id);
			} catch {
				failures++;
				log("warn", "graph_subscription_failed");
			}
		}
		if (failures) throw new Error("Subscription sync incomplete");
	}

	async stop(id: string) {
		const s = await prisma.graphSubscription.findUniqueOrThrow({
			where: { id },
		});
		const trusted = await binding(s.subscription_id);
		await slotTransaction(s.tenant_id, async (tx) => {
			const stopped = await tx.graphSubscription.updateMany({
				where: { id, state: "active" },
				data: { state: "retired" },
			});
			if (stopped.count && trusted)
				await tx.salesperson.updateMany({
					where: {
						id: s.salesperson_id,
						tenant_id: s.tenant_id,
						graph_epoch: trusted.salesperson.graph_epoch,
					},
					data: { graph_paused: true },
				});
		});
		if (trusted)
			await this.graph.removeSubscription(
				trusted.directory,
				trusted.subscription_id,
			);
	}

	async sync(id: string) {
		if (process.env.GRAPH_ENABLED === "0") return;
		const p = await prisma.salesperson.findUniqueOrThrow({
			where: { id },
			include: { tenant: true },
		});
		const scope = { tenant_id: p.tenant_id, salesperson_id: id };
		const previous = await prisma.graphSubscription.findFirst({
			where: { ...scope, state: "active" },
		});
		const current = previous && (await binding(previous.subscription_id));
		if (previous && !current)
			await prisma.graphSubscription.updateMany({
				where: {
					id: previous.id,
					state: "active",
					updated_at: previous.updated_at,
				},
				data: { state: "retired" },
			});
		const directory = p.tenant.m365_tenant_id;
		if (
			p.graph_paused ||
			!p.active ||
			p.tenant.status !== "active" ||
			!directory
		)
			return;
		if (!application() || !validId(directory) || !validId(p.graph_user_id))
			throw new InvalidBinding();
		const expires = new Date(Date.now() + 48 * 3600000).toISOString();
		if (current) {
			if (
				current.expires_at.getTime() > Date.now() + 1800000 &&
				!current.retry_at
			)
				return;
			if (
				current.failures >= 5 ||
				(current.retry_at && +current.retry_at > Date.now())
			)
				return;
			try {
				const r = await this.graph.renewSubscription(
					directory,
					current.subscription_id,
					expires,
				);
				if (
					r.subscriptionId !== current.subscription_id ||
					!(Date.parse(r.expiresAtUtc) > Date.now())
				)
					throw new InvalidBinding();
				await slotTransaction(p.tenant_id, async (tx) => {
					if (!(await binding(current.subscription_id, tx, true)))
						throw new InvalidBinding();
					await tx.graphSubscription.update({
						where: { id: current.id },
						data: {
							expires_at: new Date(r.expiresAtUtc),
							failures: 0,
							retry_at: null,
						},
					});
				});
			} catch (err) {
				const status = err instanceof GraphFailure ? err.status : 0;
				const wait = err instanceof GraphFailure ? err.retrySeconds : 0;
				await prisma.graphSubscription.updateMany({
					where: {
						id: current.id,
						state: "active",
						updated_at: current.updated_at,
					},
					data: {
						state: status === 404 ? "retired" : "active",
						failures: [401, 403].includes(status) ? 5 : { increment: 1 },
						retry_at: new Date(
							Date.now() +
								1000 * Math.max(60 * 2 ** current.failures, wait || 0),
						),
					},
				});
				throw err;
			}
			return;
		}
		// Claim creation before contacting Graph. A crashed process can be replaced after two minutes.
		const lease = new Date(Date.now() + 120000);
		const claim = await prisma.salesperson.updateMany({
			where: {
				id,
				tenant_id: p.tenant_id,
				graph_epoch: p.graph_epoch,
				tenant: { graph_epoch: p.tenant.graph_epoch },
				provision_failures: { lt: 5 },
				OR: [
					{ provision_after: null },
					{ provision_after: { lte: new Date() } },
				],
				graph_subscriptions: { none: { state: "active" } },
			},
			data: {
				provision_after: lease,
				provision_failures: { increment: 1 },
				provision_error: "creating",
			},
		});
		if (!claim.count) return;
		const owner = {
			id,
			tenant_id: p.tenant_id,
			graph_epoch: p.graph_epoch,
			provision_after: lease,
		};
		try {
			const clientState = randomSecret(32);
			const resource = collection(p.graph_user_id);
			const r = await this.graph.createSubscription(directory, {
				resource,
				expirationUtc: expires,
				clientState,
			});
			if (
				!validId(r.subscriptionId) ||
				!(Date.parse(r.expiresAtUtc) > Date.now())
			)
				throw new InvalidBinding();
			await slotTransaction(p.tenant_id, async (tx) => {
				const still = await tx.salesperson.findFirst({
					where: {
						id,
						tenant_id: p.tenant_id,
						active: true,
						graph_epoch: p.graph_epoch,
						tenant: {
							status: "active",
							graph_epoch: p.tenant.graph_epoch,
							m365_tenant_id: directory,
						},
					},
				});
				if (!still) throw new InvalidBinding();
				const released = await tx.salesperson.updateMany({
					where: owner,
					data: {
						provision_after: null,
						provision_failures: 0,
						provision_error: null,
					},
				});
				if (!released.count) throw new InvalidBinding();
				const sub = await tx.graphSubscription.create({
					data: {
						...scope,
						resource,
						subscription_id: r.subscriptionId,
						state: "active",
						expires_at: new Date(r.expiresAtUtc),
						directory,
						mailbox: p.graph_user_id,
						application: application(),
						tenant_epoch: p.tenant.graph_epoch,
						staff_epoch: p.graph_epoch,
						secret_hash: digest(clientState),
					},
				});
				// A fresh subscription never proves that notifications in the gap were delivered.
				await tx.webhookJob.create({
					data: {
						...scope,
						binding_id: sub.id,
						subscription_id: r.subscriptionId,
						resource_id: "lifecycle",
						change_type: "missed",
						received_at_utc: new Date(),
						next_run_at_utc: new Date(),
					},
				});
			});
		} catch (error) {
			const status = error instanceof GraphFailure ? error.status : 0;
			const delay =
				error instanceof GraphFailure
					? Math.min(86400, error.retrySeconds || 0)
					: 0;
			const denied = [400, 401, 403].includes(status);
			await prisma.salesperson.updateMany({
				where: owner,
				data: {
					provision_error: denied
						? "authorization"
						: status === 429
							? "rate_limit"
							: "creation_failed",
					provision_after: new Date(
						Date.now() + 1000 * Math.max(60 * 2 ** p.provision_failures, delay),
					),
					...(denied ? { provision_failures: 5 } : {}),
				},
			});
			throw error;
		}
	}
}
