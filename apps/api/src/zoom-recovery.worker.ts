import { Injectable } from "@nestjs/common";
import { Interval } from "@nestjs/schedule";
import { prisma as db } from "./prisma";
import { recoverExpired } from "./zoom";
import { log } from "./zoom-operations";
import { securityEvent } from "./utils/logger";

@Injectable()
export class ZoomRecoveryWorker {
	private running = false;

	@Interval(10000)
	async tick() {
		if (this.running) return;
		this.running = true;
		try {
			await sweepZoomLeases();
		} catch {
			securityEvent("internal_error");
		} finally {
			this.running = false;
		}
	}
}

// Use the same tenant-first ordering as the API. Re-read after claiming the
// tenant so a worker which waited for a commit never acts on a stale snapshot.
export async function sweepZoomLeases() {
	return db
		.$transaction(async (tx) => {
			const rows = await tx.$queryRaw<{ id: string }[]>`
			SELECT c.id FROM "ZoomConnection" c JOIN tenants t ON t.id=c.tenant
			WHERE c.status IN ('REFRESHING','EXCHANGING')
				AND c.lease <= clock_timestamp() AT TIME ZONE 'UTC'
			ORDER BY c.lease LIMIT 25 FOR UPDATE OF t SKIP LOCKED`;
			let count = 0;
			for (const { id } of rows) {
				const c = await tx.zoomConnection.findUniqueOrThrow({
					where: { id },
					include: { credential: true, approval: true },
				});
				if (await recoverExpired(tx, c)) count++;
			}
			return count;
		})
		.then(async (count) => {
			// A disconnect, suspension or crashed revoke may leave no lease at all.
			await db.$transaction(async (tx) => {
				const ops = await tx.$queryRaw<{ id: string; connectionId: string }[]>`
				SELECT o.id, o."connectionId" FROM "ZoomOperation" o JOIN tenants t ON t.id=o.tenant
				WHERE o.outcome='SENT' AND o.started < clock_timestamp() - interval '1 minute'
				ORDER BY o.started LIMIT 25 FOR UPDATE OF t SKIP LOCKED`;
				for (const { id, connectionId } of ops) {
					const op = await tx.zoomOperation.findFirst({
						where: { id, outcome: "SENT" },
					});
					if (!op) continue;
					const c = await tx.zoomConnection.findUniqueOrThrow({
						where: { id: connectionId },
					});
					await tx.zoomOperation.update({
						where: { id },
						data: { outcome: "UNKNOWN" },
					});
					await log(
						tx,
						{ ...c, generation: op.generation, fence: op.fence },
						"UNKNOWN",
						"worker",
						id,
					);
				}
			});
			return count;
		});
}
