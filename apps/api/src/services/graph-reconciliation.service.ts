import { activeOccupancy, parseBusinessHours } from "./slot-policy";
import { Injectable } from "@nestjs/common";
import { Prisma, WebhookJob } from "@prisma/client";
import { prisma } from "../prisma";
import { GraphClient, GraphFailure } from "../clients/graph.client";
import { parseIsoToUtc } from "../utils/time";
import { slotTransaction } from "./slot-lock";
import {
	authorizeJob,
	digest,
	InvalidBinding,
	lifecycle,
	validId,
} from "./graph-binding";

@Injectable()
export class GraphReconciliationService {
	private graph = new GraphClient();

	async handleWebhookJob(input: WebhookJob) {
		// Never use the broker's copy as authority. A partial unique index also serializes
		// different notifications for one resource without locking during network calls.
		const id = input.id;
		try {
			const claim = await prisma.webhookJob.updateMany({
				where: {
					id,
					binding_id: { not: null },
					status: "pending",
					next_run_at_utc: { lte: new Date() },
					attempts: { equals: input.attempts, lt: 5 },
				},
				data: {
					status: "processing",
					attempts: { increment: 1 },
					processing_started_at_utc: new Date(),
					last_error: null,
				},
			});
			if (!claim.count) return;
		} catch (e) {
			if (
				e instanceof Prisma.PrismaClientKnownRequestError &&
				e.code === "P2002"
			)
				return;
			throw e;
		}
		const job = await prisma.webhookJob.findUniqueOrThrow({ where: { id } });
		if (job.status !== "processing" || job.attempts !== input.attempts + 1)
			return;
		const lease = { id, attempts: job.attempts, status: "processing" as const };
		try {
			const s = await authorizeJob(job);
			const scope = {
				tenant_id: s.tenant_id,
				salesperson_id: s.salesperson_id,
			};
			const kind = job.change_type;
			const recovery = new Set<string>();
			let start: Date | null = null,
				end: Date | null = null;
			if (kind === "missed") {
				const pad = parseBusinessHours(s.tenant).bufferMinutes * 60000;
				const rows = await prisma.booking.findMany({
					where: {
						...scope,
						...activeOccupancy(new Date()),
						end_at_utc: { gt: new Date() },
					},
					select: {
						start_at_utc: true,
						end_at_utc: true,
						graph_event: { select: { event_id: true } },
					},
				});
				if (rows.length) {
					const min = rows.reduce(
						(v, b) => Math.min(v, +b.start_at_utc),
						Infinity,
					);
					const max = rows.reduce((v, b) => Math.max(v, +b.end_at_utc), 0);
					await authorizeJob(job);
					for (const eventId of await this.graph.calendarIds(
						s.directory,
						s.mailbox,
						new Date(min - pad),
						new Date(max + pad),
					))
						recovery.add(eventId);
					for (const b of rows)
						if (b.graph_event) recovery.add(b.graph_event.event_id);
					for (const key of recovery)
						if (!key || !validId(key)) throw new Error("Invalid calendar");
				}
			} else if (!lifecycle.includes(kind)) {
				try {
					const event = await this.graph.getEvent(
						s.directory,
						s.mailbox,
						job.resource_id,
					);
					if (event.eventId !== job.resource_id) throw new InvalidBinding();
					start = parseIsoToUtc(event.startUtc);
					end = parseIsoToUtc(event.endUtc);
					if (end <= start) throw new Error("Invalid event");
				} catch (e) {
					if (!(e instanceof GraphFailure && e.status === 404)) throw e;
				}
			}

			await slotTransaction(s.tenant_id, async (tx) => {
				const current = await authorizeJob(job, tx, true);
				const now = new Date();
				const pad = parseBusinessHours(current.tenant).bufferMinutes * 60000;
				const affected = lifecycle.includes(kind)
					? []
					: await tx.booking.findMany({
							where: {
								...scope,
								AND: [
									activeOccupancy(now),
									{
										OR: [
											{ graph_event: { is: { event_id: job.resource_id } } },
											...(start && end
												? [
														{
															start_at_utc: { lt: new Date(+end + pad) },
															end_at_utc: { gt: new Date(+start - pad) },
														},
													]
												: []),
										],
									},
								],
							},
							include: { graph_event: true },
							orderBy: { id: "asc" },
						});
				const hash = digest(
					JSON.stringify([
						start,
						end,
						affected.map((b) => [
							b.id,
							b.start_at_utc,
							b.end_at_utc,
							b.graph_event?.event_id,
						]),
					]),
				);
				const last = await tx.webhookJob.findFirst({
					where: {
						binding_id: s.id,
						resource_id: job.resource_id,
						status: "done",
					},
					orderBy: { completion_order: "desc" },
					select: { result_hash: true },
				});
				const [seq] = await tx.$queryRaw<
					{ n: bigint }[]
				>`SELECT nextval('graph_completion_order') AS n`;
				// Fence a crashed/expired attempt and commit the business effect with the receipt.
				const done = await tx.webhookJob.updateMany({
					where: {
						...lease,
						binding_id: s.id,
						resource_id: job.resource_id,
						change_type: kind,
					},
					data: {
						status: "done",
						processing_started_at_utc: null,
						result_hash: hash,
						completion_order: seq.n,
					},
				});
				if (!done.count) return;
				if (
					kind === "subscriptionRemoved" ||
					kind === "reauthorizationRequired"
				) {
					await tx.graphSubscription.update({
						where: { id: s.id },
						data:
							kind === "subscriptionRemoved"
								? { state: "retired" }
								: { retry_at: now, failures: 0 },
					});
				}
				if (recovery.size)
					await tx.webhookJob.createMany({
						data: [...recovery].map((resource_id) => ({
							...scope,
							binding_id: s.id,
							subscription_id: s.subscription_id,
							resource_id,
							change_type: "updated",
							received_at_utc: now,
							next_run_at_utc: now,
						})),
					});
				if (last?.result_hash !== hash)
					for (const b of affected) {
						const own = b.graph_event?.event_id === job.resource_id;
						if (
							own &&
							start &&
							end &&
							+start === +b.start_at_utc &&
							+end === +b.end_at_utc
						)
							continue;
						await tx.auditLog.create({
							data: {
								tenant_id: s.tenant_id,
								actor_type: "system",
								actor_id: "webhook-worker",
								action: "calendar_review_required",
								target_type: "booking",
								target_id: b.id,
								meta_json: {
									job_id: id,
									reason: own ? (start ? "updated" : "missing") : "overlap",
								},
								created_at_utc: now,
							},
						});
					}
				await tx.auditLog.create({
					data: {
						tenant_id: s.tenant_id,
						actor_type: "system",
						actor_id: "webhook-worker",
						action: "webhook_job_status",
						target_type: "webhook_job",
						target_id: id,
						meta_json: { status: "done", kind },
						created_at_utc: now,
					},
				});
			});
		} catch (error) {
			const failure = error instanceof GraphFailure ? error : null;
			const denied =
				error instanceof InvalidBinding ||
				[400, 401, 403].includes(failure?.status ?? 0);
			const terminal = denied || job.attempts >= 5;
			const delay = Math.max(
				2 ** (job.attempts - 1),
				Math.min(86400, failure?.retrySeconds || 0),
			);
			await prisma.webhookJob.updateMany({
				where: lease,
				data: {
					status: terminal ? "failed" : "pending",
					last_error: denied
						? "authorization"
						: failure?.status === 429
							? "rate_limit"
							: "temporary",
					processing_started_at_utc: null,
					next_run_at_utc: terminal
						? null
						: new Date(Date.now() + delay * 1000 + Math.random() * 500),
				},
			});
		}
	}
}
