import { Body, Controller, Post, Query, Res, Inject } from "@nestjs/common";
import { Response } from "express";
import { randomUUID } from "node:crypto";
import {
	graphBatch as batch,
	graphNotification as notification,
} from "@booking/shared";
import { prisma } from "./prisma";
import { IQueue } from "./queue/queue.interface";
import { WEBHOOK_QUEUE, WebhookQueueItem } from "./queue/webhook.queue";
import { binding, digest, matches, validId } from "./services/graph-binding";
import { log } from "./utils/logger";

@Controller("/v1/webhooks")
export class WebhooksController {
	constructor(
		@Inject(WEBHOOK_QUEUE) private readonly queue: IQueue<WebhookQueueItem>,
	) {}
	@Post("graph")
	async graphWebhook(
		@Query("validationToken") challenge: unknown,
		@Body() body: unknown,
		@Res() res: Response,
	) {
		res.setHeader("Cache-Control", "no-store");
		if (challenge !== undefined) {
			if (
				typeof challenge !== "string" ||
				!challenge.trim() ||
				challenge.length > 2048 ||
				/[\r\n\0]/.test(challenge) ||
				(body && Object.keys(body).length)
			)
				return res.status(400).end();
			return res.status(200).type("text/plain").send(challenge);
		}
		const parsed = batch.safeParse(body);
		if (!parsed.success) return res.status(400).end();
		try {
			const jobs = await Promise.all(
				parsed.data.value.map(async (raw) => {
					const result = notification.safeParse(raw);
					if (!result.success) return;
					const n = result.data;
					if (Boolean(n.changeType) === Boolean(n.lifecycleEvent)) return;
					const s = await binding(n.subscriptionId);
					if (
						!s ||
						!matches(s.secret_hash, n.clientState) ||
						s.directory.toLowerCase() !== n.tenantId.toLowerCase()
					)
						return;
					if (!n.lifecycleEvent && !n.resource) return;
					const parts = (n.resource ?? s.resource)
						.replace(/^\//, "")
						.split("/");
					if (
						parts.length !== (n.lifecycleEvent ? 3 : 4) ||
						parts[0].toLowerCase() !== "users" ||
						parts[2].toLowerCase() !== "events" ||
						parts[1].toLowerCase() !== s.mailbox.toLowerCase()
					)
						return;
					const resource = n.lifecycleEvent ? "lifecycle" : parts[3];
					if (
						!validId(resource) ||
						(n.resourceData &&
							(n.lifecycleEvent ||
								n.resourceData.id !== resource ||
								(n.resourceData["@odata.type"] &&
									!/^#?microsoft\.graph\.event$/i.test(
										n.resourceData["@odata.type"],
									)) ||
								(n.resourceData["@odata.id"] &&
									n.resourceData["@odata.id"].replace(/^\//, "") !==
										parts.join("/"))))
					)
						return;
					const change = n.changeType ?? n.lifecycleEvent!;
					const jobId = randomUUID();
					// ID-less updates always trigger a fresh read. The worker compares observed states.
					const dedupe = n.id
						? digest(JSON.stringify([s.id, resource, change, n.id]))
						: null;
					const saved = await prisma.webhookJob.createMany({
						skipDuplicates: true,
						data: [
							{
								id: jobId,
								tenant_id: s.tenant_id,
								salesperson_id: s.salesperson_id,
								binding_id: s.id,
								subscription_id: s.subscription_id,
								change_type: change,
								resource_id: resource,
								received_at_utc: new Date(),
								next_run_at_utc: new Date(),
								dedupe_key: dedupe,
							},
						],
					});
					return saved.count ? jobId : "duplicate";
				}),
			);
			if (jobs.includes(undefined)) log("warn", "graph_notification_discarded");
			// DB is the durable queue. A broker failure is recovered by enqueueDueJobs.
			const dispatch = Promise.all(
				jobs.map(async (jobId) => {
					if (jobId && jobId !== "duplicate")
						await this.queue
							.enqueue({ jobId })
							.catch(() => log("warn", "graph_enqueue_deferred"));
				}),
			);
			await Promise.race([
				dispatch,
				new Promise((resolve) => setTimeout(resolve, 250)),
			]);
			return res.status(202).end();
		} catch {
			log("error", "graph_persistence_failed");
			return res.status(503).end();
		}
	}
}
