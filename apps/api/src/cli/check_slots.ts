import { readFileSync } from "node:fs";
import { DateTime } from "luxon";
import { prisma } from "../prisma";
import {
	buildAvailabilityContext,
	parseBusinessHours,
} from "../services/slot-policy";
import { parseIsoToUtc } from "../utils/time";

// One entry per staff member with complete, independently exported busy intervals.
// Omitted staff are unverified. Include event IDs to distinguish a booking's own mirror.
type Calendar = {
	tenant: string;
	staff: string;
	busy: { start: string; end: string; event?: string }[];
};

export async function checkSlots(calendars: Calendar[] = []) {
	const rows = await prisma.$transaction(async (tx) => {
		await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");
		return tx.$queryRaw<
			{
				id: string;
				tenant_id: string;
				salesperson_id: string;
				status: string;
				start_at_utc: Date;
				end_at_utc: Date;
				public_timezone: string;
				public_business_hours: import("@prisma/client").Prisma.JsonValue;
				mismatch: boolean;
				active: boolean;
				expires: Date | null;
				event_id: string | null;
				linked: boolean;
			}[]
		>`SELECT b.id,b.tenant_id,b.salesperson_id,b.status,b.start_at_utc,b.end_at_utc,
       t.public_timezone,t.public_business_hours,t.m365_tenant_id IS NOT NULL AS linked,
       s.tenant_id IS DISTINCT FROM b.tenant_id OR c.tenant_id IS DISTINCT FROM b.tenant_id AS mismatch,
       s.active,h.expires_at_utc AS expires,g.event_id
       FROM bookings b JOIN tenants t ON t.id=b.tenant_id LEFT JOIN salespersons s ON s.id=b.salesperson_id
       LEFT JOIN customers c ON c.id=b.customer_id LEFT JOIN holds h ON h.booking_id=b.id
       LEFT JOIN graph_events g ON g.booking_id=b.id ORDER BY b.salesperson_id,b.start_at_utc`;
	});
	const findings: Record<string, number> = {};
	const add = (key: string) => {
		findings[key] = (findings[key] ?? 0) + 1;
	};
	const now = new Date();
	let prior: typeof rows = [];
	for (const b of rows) {
		if (b.mismatch) add("ownership");
		const a = +b.start_at_utc,
			z = +b.end_at_utc;
		if (!(z > a)) add("invalid_range");
		if (["hold", "pending_verify"].includes(b.status)) {
			if (!b.expires) {
				add("missing_hold");
				continue;
			}
			if (b.expires <= now) {
				add("expired_active");
				continue;
			}
		} else {
			if (b.expires) add("unexpected_hold");
			if (b.status !== "confirmed") continue;
		}
		if (!b.active) add("inactive");
		const local = DateTime.fromMillis(a, { zone: b.public_timezone });
		const date = local.toISODate();
		const ctx =
			date &&
			buildAvailabilityContext(
				b,
				date,
				b.public_timezone,
				local
					.startOf("day")
					.minus({ minutes: parseBusinessHours(b).leadTimeMinutes }),
			);
		if (
			!ctx ||
			!ctx.slots.some(
				(s) =>
					Date.parse(s.start_at_utc) === a && Date.parse(s.end_at_utc) === z,
			)
		)
			add(
				parseBusinessHours(b).closedDates.includes(date ?? "")
					? "closed_date"
					: "hours_grid_or_closed",
			);
		const pad = parseBusinessHours(b).bufferMinutes * 60000;
		if (prior[0]?.salesperson_id !== b.salesperson_id) prior = [];
		prior = prior.filter((x) => +x.end_at_utc + pad > a);
		for (const x of prior) {
			if (+x.end_at_utc <= a) add("buffer");
			else {
				add(+x.start_at_utc === a && +x.end_at_utc === z ? "exact" : "partial");
				if ((x.status === "confirmed") !== (b.status === "confirmed"))
					add("mixed");
			}
		}
		prior.push(b);
		const calendar = calendars.find(
			(c) => c.tenant === b.tenant_id && c.staff === b.salesperson_id,
		);
		if (b.linked && !calendar) add("external_unverified");
		for (const busy of calendar?.busy ?? []) {
			const from = +parseIsoToUtc(busy.start),
				to = +parseIsoToUtc(busy.end);
			if (from >= to) throw new Error("Invalid interval");
			if (b.event_id && busy.event === b.event_id) {
				if (a !== from || z !== to) add("mirror_changed");
			} else if (from < z + pad && to > a - pad) add("external_overlap");
		}
	}
	return findings;
}
if (require.main === module) {
	checkSlots(
		process.argv[2] ? JSON.parse(readFileSync(process.argv[2], "utf8")) : [],
	)
		.then((result) => {
			console.log(JSON.stringify(result));
			if (Object.keys(result).length) process.exitCode = 2;
		})
		.catch(() => {
			console.error("Slot inspection failed");
			process.exitCode = 1;
		})
		.finally(() => prisma.$disconnect());
}
