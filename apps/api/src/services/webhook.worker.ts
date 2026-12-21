import {
	Inject,
	Injectable,
	OnModuleDestroy,
	OnModuleInit,
} from "@nestjs/common";
import { prisma } from "../prisma";
import { IQueue } from "../queue/queue.interface";
import { WEBHOOK_QUEUE, WebhookQueueItem } from "../queue/webhook.queue";
import { GraphReconciliationService } from "./graph-reconciliation.service";
import { utcNow } from "../utils/time";

import { DateTime } from "luxon";
import { log } from "../utils/logger";

const STALE_MINUTES = 5;
const ENQUEUE_INTERVAL_MS = 2_000;
const DEQUEUE_IDLE_WAIT_MS = 500;

@Injectable()
export class WebhookWorker implements OnModuleInit, OnModuleDestroy {
	private enqueueTimer: NodeJS.Timeout | null = null;
	private queueTask: Promise<void> | null = null;
	private running = false;

	constructor(
		@Inject(WEBHOOK_QUEUE) private readonly queue: IQueue<WebhookQueueItem>,
		private readonly reconciliation: GraphReconciliationService,
	) {}

	onModuleInit() {
		this.running = true;

		this.enqueueTimer = setInterval(() => {
			this.enqueueDueJobs().catch((err) => {
				log("error", "webhook_enqueue_due_jobs_failed", {
					err: err instanceof Error ? err.message : String(err),
				});
			});
		}, ENQUEUE_INTERVAL_MS);

		void this.enqueueDueJobs().catch((err) => {
			log("error", "webhook_enqueue_due_jobs_failed", {
				err: err instanceof Error ? err.message : String(err),
			});
		});

		if (this.queue.consume) {
			this.queueTask = this.queue
				.consume(async (item) => {
					await this.processItem(item);
				})
				.catch((err) => {
					log("error", "webhook_queue_consume_failed", {
						err: err instanceof Error ? err.message : String(err),
					});
				});
			return;
		}

		this.queueTask = this.runDequeueLoop();
	}

	async onModuleDestroy() {
		this.running = false;
		if (this.enqueueTimer) {
			clearInterval(this.enqueueTimer);
			this.enqueueTimer = null;
		}
		if (this.queue.close) {
			await this.queue.close().catch((err) => {
				log("warn", "webhook_queue_close_failed", {
					err: err instanceof Error ? err.message : String(err),
				});
			});
		}
		if (this.queueTask) {
			await this.queueTask.catch(() => {
				// already logged
			});
			this.queueTask = null;
		}
	}

	private async runDequeueLoop() {
		while (this.running) {
			let item: WebhookQueueItem | null = null;
			try {
				item = await this.queue.dequeue();
			} catch (err) {
				log("warn", "webhook_queue_dequeue_failed", {
					err: err instanceof Error ? err.message : String(err),
				});
				await this.sleep(DEQUEUE_IDLE_WAIT_MS);
				continue;
			}

			if (!item) {
				await this.sleep(DEQUEUE_IDLE_WAIT_MS);
				continue;
			}

			try {
				await this.processItem(item);
			} catch (err) {
				log("error", "webhook_process_item_failed", {
					jobId: item.jobId,
					err: err instanceof Error ? err.message : String(err),
				});
			}
		}
	}

	async enqueueDueJobs() {
		const now = utcNow();
		const stale = DateTime.fromJSDate(now)
			.minus({ minutes: STALE_MINUTES })
			.toJSDate();
		await prisma.webhookJob.updateMany({
			where: {
				binding_id: { not: null },
				status: "processing",
				processing_started_at_utc: { lt: stale },
				attempts: { gte: 5 },
			},
			data: { status: "failed", last_error: "lease_exhausted" },
		});
		await prisma.webhookJob.updateMany({
			where: {
				binding_id: { not: null },
				status: "processing",
				processing_started_at_utc: { lt: stale },
				attempts: { lt: 5 },
			},
			data: {
				status: "pending",
				processing_started_at_utc: null,
				next_run_at_utc: now,
			},
		});
		const due = await prisma.webhookJob.findMany({
			where: {
				binding_id: { not: null },
				status: "pending",
				OR: [
					{ processing_started_at_utc: null },
					{ processing_started_at_utc: { lt: new Date(+now - 30000) } },
				],
				next_run_at_utc: { lte: now },
			},
			orderBy: { next_run_at_utc: "asc" },
			take: 25,
			select: { id: true },
		});
		for (const { id } of due) {
			const sent = await prisma.webhookJob.updateMany({
				where: {
					id,
					status: "pending",
					OR: [
						{ processing_started_at_utc: null },
						{ processing_started_at_utc: { lt: new Date(+now - 30000) } },
					],
					next_run_at_utc: { lte: now },
				},
				data: { processing_started_at_utc: now },
			});
			if (sent.count)
				await this.queue
					.enqueue({ jobId: id })
					.catch(() => log("warn", "graph_enqueue_deferred"));
		}
	}

	async processItem(item: WebhookQueueItem) {
		if (
			!item ||
			typeof item.jobId !== "string" ||
			!/^[0-9a-f-]{36}$/i.test(item.jobId)
		)
			return;
		const job = await prisma.webhookJob.findUnique({
			where: { id: item.jobId },
		});
		if (job?.binding_id) await this.reconciliation.handleWebhookJob(job);
	}

	private async sleep(ms: number) {
		await new Promise<void>((resolve) => {
			setTimeout(resolve, ms);
		});
	}
}
