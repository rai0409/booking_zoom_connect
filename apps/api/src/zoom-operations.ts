import type { Prisma, ZoomConnection } from "@prisma/client";
import { ForbiddenException } from "@nestjs/common";
import { lockTenant } from "./customer.controller";
import { prisma as db } from "./prisma";

type Tx = Prisma.TransactionClient;
function requireMatch(value: unknown): asserts value {
	if (!value) throw new ForbiddenException();
}

export function log(
	tx: Tx,
	c: ZoomConnection,
	action: string,
	actor = "system",
	operation?: string,
	confirmedAt?: Date,
) {
	return tx.auditLog.create({
		data: {
			tenant_id: c.tenant,
			actor_type: "zoom",
			actor_id: actor,
			target_type: "connection",
			target_id: c.id,
			meta_json: {
				generation: c.generation,
				fence: c.fence,
				staff: c.staff,
				operation,
				confirmedAt: confirmedAt?.toISOString(),
			},
			action: "zoom_" + action,
			created_at_utc: new Date(),
		},
	});
}

function binding(c: ZoomConnection) {
	return {
		tenant: c.tenant,
		connectionId: c.id,
		generation: c.generation,
		fence: c.fence,
	};
}

// Commit the intent before outbound I/O. SENT includes a crash before dispatch.
export async function sent(
	tx: Tx,
	c: ZoomConnection,
	kind: "ISSUE" | "REFRESH" | "REVOKE",
) {
	const op = await tx.zoomOperation.create({ data: { ...binding(c), kind } });
	await log(tx, c, kind + "_sent", "system", op.id);
	return op.id;
}

export async function complete(
	tx: Tx,
	c: ZoomConnection,
	id: string,
	outcome: "SAVED" | "CONFIRMED" | "UNKNOWN",
) {
	const changed = await tx.zoomOperation.updateMany({
		where: { id, ...binding(c), outcome: "SENT" },
		data: { outcome },
	});
	if (changed.count) await log(tx, c, outcome, "system", id);
	else requireMatch(outcome === "UNKNOWN");
}

export async function dbNow(tx: Tx) {
	const [r] = await tx.$queryRaw<
		{ now: Date }[]
	>`SELECT clock_timestamp() AS now`;
	return r.now;
}

// Only a trusted, offline reviewer adapter may call this after validating the
// external receipt and checking that all in-flight requests have settled.
// No customer endpoint accepts a digest or a self-reported confirmation.
export async function recordRevocationEvidence(proof: {
	tenant: string;
	connectionId: string;
	staff: string;
	generation: number;
	receiptSha256: string;
	confirmedAt: Date;
	result: "ALL_GRANTS_REVOKED";
}) {
	return db.$transaction(async (tx) => {
		const {
			tenant,
			connectionId,
			staff,
			generation,
			receiptSha256,
			confirmedAt,
		} = proof;
		requireMatch(
			proof.result === "ALL_GRANTS_REVOKED" &&
				/^[a-f0-9]{64}$/.test(receiptSha256) &&
				new Set(receiptSha256).size >= 8 &&
				typeof connectionId === "string" &&
				typeof staff === "string" &&
				Number.isSafeInteger(generation),
		);
		await lockTenant(tx, tenant);
		const c = await tx.zoomConnection.findFirst({
			where: {
				id: connectionId,
				tenant,
				staff,
				generation,
				status: "REVOKE_PENDING",
				credential: null,
			},
		});
		requireMatch(c);
		const pending = await tx.auditLog.findFirst({
			where: {
				tenant_id: tenant,
				target_id: c.id,
				action: "zoom_REVOKE_PENDING",
			},
			orderBy: { created_at_utc: "desc" },
		});
		requireMatch(
			pending &&
				confirmedAt instanceof Date &&
				confirmedAt >= pending.created_at_utc &&
				confirmedAt <= (await dbNow(tx)),
		);
		requireMatch(
			!(await tx.zoomOperation.count({
				where: { connectionId, outcome: "SENT" },
			})),
		);
		const receipt = await tx.zoomOperation.create({
			data: {
				...binding(c),
				kind: "EVIDENCE",
				outcome: "VERIFIED",
				evidence: receiptSha256,
			},
		});
		await log(tx, c, "evidence_verified", "reviewer", receipt.id, confirmedAt);
		return receipt.id;
	});
}

export async function reconcile(
	tx: Tx,
	c: ZoomConnection,
	actor: string,
	evidenceId: unknown,
) {
	requireMatch(c.status === "REVOKE_PENDING" && typeof evidenceId === "string");
	const proof = await tx.zoomOperation.findFirst({
		where: { ...binding(c), kind: "EVIDENCE", outcome: "VERIFIED" },
	});
	requireMatch(proof && proof.id === evidenceId && proof.evidence);
	requireMatch(
		await tx.auditLog.findFirst({
			where: {
				tenant_id: c.tenant,
				target_id: c.id,
				action: "zoom_evidence_verified",
				AND: [
					{ meta_json: { path: ["operation"], equals: proof.id } },
					{ meta_json: { path: ["staff"], equals: c.staff } },
				],
			},
		}),
	);
	await tx.zoomOperation.updateMany({
		where: { connectionId: c.id, outcome: "UNKNOWN" },
		data: { outcome: "RECONCILED" },
	});
	await tx.zoomOperation.update({
		where: { id: proof.id },
		data: { outcome: "CONFIRMED" },
	});
	await tx.zoomConnection.update({
		where: { id: c.id },
		data: { status: "DISCONNECTED" },
	});
	await tx.zoomHostApproval.deleteMany({ where: { id: c.id } });
	await log(tx, c, "reconciled", actor, proof.id);
	return { status: "DISCONNECTED" };
}
