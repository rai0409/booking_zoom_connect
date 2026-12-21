import { Prisma } from "@prisma/client";
import { ConflictException } from "@nestjs/common";
import { prisma } from "../prisma";

// Serialize assignment, configuration and occupancy in the same order, including inactive staff.
export async function slotTransaction<T>(
	tenantId: string,
	work: (tx: Prisma.TransactionClient) => Promise<T>,
) {
	try {
		return await prisma.$transaction(
			async (tx) => {
				await tx.$executeRawUnsafe("SET LOCAL lock_timeout = '3s'");
				await tx.$queryRaw`SELECT id FROM tenants WHERE id=${tenantId}::uuid FOR UPDATE`;
				await tx.$queryRaw`SELECT id FROM salespersons WHERE tenant_id=${tenantId}::uuid ORDER BY id FOR UPDATE`;
				return work(tx);
			},
			{ isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
		);
	} catch (err) {
		if (
			err instanceof Prisma.PrismaClientKnownRequestError &&
			(["P2034", "P2002", "P2028"].includes(err.code) ||
				["40P01", "55P03", "23P01"].includes(String(err.meta?.code)))
		) {
			throw new ConflictException({
				code: "SLOT_UNAVAILABLE",
				message: "Slot contention",
			});
		}
		throw err;
	}
}
