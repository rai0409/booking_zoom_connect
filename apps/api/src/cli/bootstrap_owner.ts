import { bootstrapOwner } from "../customer.controller";
import { prisma } from "../prisma";
const [tenant, user, approval, flag] = process.argv.slice(2);
if (flag !== "--approved" || process.argv.length !== 6) process.exit(2);
bootstrapOwner(tenant, user, approval)
	.catch(() => {
		console.error("Owner assignment rejected");
		process.exitCode = 1;
	})
	.finally(() => prisma.$disconnect());
