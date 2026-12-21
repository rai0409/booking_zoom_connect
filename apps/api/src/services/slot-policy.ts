import {
	BadRequestException,
	ServiceUnavailableException,
} from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { DateTime } from "luxon";
type AvailabilitySlot = { start_at_utc: string; end_at_utc: string };
type BusySlot = { startUtc: string; endUtc: string };
type AvailabilityContext = {
	tzForAvailability: string;
	bufferMinutes: number;
	dayOpen: DateTime;
	dayEnd: DateTime;
	slots: AvailabilitySlot[];
	dayStartUtc: Date;
	dayEndUtc: Date;
};

export function parseBusinessHours(tenant: {
	public_business_hours: Prisma.JsonValue | null;
}) {
	const cfg = (tenant.public_business_hours ?? {}) as any;
	if (typeof cfg !== "object" || Array.isArray(cfg))
		throw new ServiceUnavailableException("Invalid calendar configuration");
	const slotMinutes = Number(cfg.slot_minutes ?? 60);
	const leadTimeMinutes = Number(cfg.lead_time_minutes ?? 0);
	const bufferMinutes = Number(cfg.buffer_minutes ?? 10);
	const maxDaysAhead = Number(cfg.max_days_ahead ?? 7);
	const closedDates: string[] = Array.isArray(cfg.closed_dates)
		? cfg.closed_dates
		: [];

	if (
		(cfg.closed_dates != null && !Array.isArray(cfg.closed_dates)) ||
		closedDates.some(
			(value) =>
				typeof value !== "string" ||
				!/^\d{4}-\d{2}-\d{2}$/.test(value) ||
				!DateTime.fromISO(value, { zone: "utc" }).isValid,
		) ||
		(cfg.weekly != null &&
			(typeof cfg.weekly !== "object" || Array.isArray(cfg.weekly)))
	)
		throw new ServiceUnavailableException("Invalid calendar configuration");
	const defaultWeekly: Record<string, any> = {
		mon: { open: "09:00", close: "18:00", breaks: [] },
		tue: { open: "09:00", close: "18:00", breaks: [] },
		wed: { open: "09:00", close: "18:00", breaks: [] },
		thu: { open: "09:00", close: "18:00", breaks: [] },
		fri: { open: "09:00", close: "18:00", breaks: [] },
		sat: null,
		sun: null,
	};

	const weekly = {
		...defaultWeekly,
		...((cfg.weekly || {}) as Record<string, any>),
	};

	if (
		![slotMinutes, leadTimeMinutes, bufferMinutes, maxDaysAhead].every(
			(n) => Number.isSafeInteger(n) && n >= 0,
		) ||
		!slotMinutes ||
		slotMinutes > 1440 ||
		bufferMinutes > 525600 ||
		maxDaysAhead > 36500 ||
		leadTimeMinutes > 52560000
	)
		throw new ServiceUnavailableException("Invalid calendar configuration");
	return {
		slotMinutes,
		leadTimeMinutes,
		bufferMinutes,
		maxDaysAhead,
		closedDates,
		weekly,
	};
}

export function parseHm(hm: string, fallback: number) {
	if (!hm || typeof hm !== "string") return fallback;
	const m = hm.match(/^([01]?\d|2[0-3]):([0-5]\d)$/);
	if (!m) return fallback;
	return Number(m[1]) * 60 + Number(m[2]);
}

export function buildAvailabilityContext(
	tenant: { public_business_hours: Prisma.JsonValue | null },
	date: string,
	tzForAvailability: string,
	clock: DateTime = DateTime.utc(),
): AvailabilityContext | null {
	if (
		!/^\d{4}-\d{2}-\d{2}$/.test(date) ||
		!DateTime.fromISO(date, { zone: "utc" }).isValid
	)
		throw new BadRequestException("Invalid date");
	const dayStart = DateTime.fromISO(date, { zone: tzForAvailability }).startOf(
		"day",
	);
	// No wall-clock disambiguation in the public contract.
	if (
		!dayStart.isValid ||
		dayStart.toISODate() !== date ||
		dayStart.hour !== 0 ||
		dayStart.minute !== 0 ||
		dayStart.getPossibleOffsets().length !== 1 ||
		dayStart.endOf("day").offset !== dayStart.offset
	)
		return null;
	const {
		slotMinutes,
		leadTimeMinutes,
		bufferMinutes,
		maxDaysAhead,
		closedDates,
		weekly,
	} = parseBusinessHours(tenant);

	const todayLocal = clock.setZone(tzForAvailability).startOf("day");
	const targetLocal = dayStart.startOf("day");
	if (targetLocal < todayLocal) return null;
	if (targetLocal > todayLocal.plus({ days: maxDaysAhead })) return null;
	if (closedDates.includes(date)) return null;

	const weekdayKey = targetLocal.setLocale("en").toFormat("ccc").toLowerCase();
	const dayCfg = weekly[weekdayKey];

	if (!dayCfg || (dayCfg.closed != null && dayCfg.closed !== false))
		return null;

	const openMin = parseHm(dayCfg?.open, -1);
	const closeMin = parseHm(dayCfg?.close, -1);
	if (openMin < 0 || closeMin <= openMin) return null;

	if (dayCfg.breaks != null && !Array.isArray(dayCfg.breaks)) return null;
	const breaks = Array.isArray(dayCfg?.breaks) ? dayCfg.breaks : [];
	const breakRanges = breaks
		.map((b: any) => ({
			startMin: parseHm(b?.start, -1),
			endMin: parseHm(b?.end, -1),
		}))
		.filter((r: any) => r.startMin >= 0 && r.endMin > r.startMin);

	if (breakRanges.length !== breaks.length) return null;
	const dayOpen = targetLocal.set({
		hour: Math.floor(openMin / 60),
		minute: openMin % 60,
		second: 0,
		millisecond: 0,
	});
	const dayEnd = targetLocal.set({
		hour: Math.floor(closeMin / 60),
		minute: closeMin % 60,
		second: 0,
		millisecond: 0,
	});
	const leadCutoffUtc = clock.plus({ minutes: leadTimeMinutes });

	const slots: AvailabilitySlot[] = [];
	let cursor = dayOpen;
	while (cursor.plus({ minutes: slotMinutes }) <= dayEnd) {
		const end = cursor.plus({ minutes: slotMinutes });
		const startMinLocal = cursor.hour * 60 + cursor.minute;
		const endMinLocal = end.hour * 60 + end.minute;
		const overlapsBreak = breakRanges.some(
			(r: any) => startMinLocal < r.endMin && endMinLocal > r.startMin,
		);
		if (!overlapsBreak) {
			const startUtc = cursor.toUTC();
			if (startUtc >= leadCutoffUtc) {
				slots.push({
					start_at_utc: startUtc.toISO() || "",
					end_at_utc: end.toUTC().toISO() || "",
				});
			}
		}
		cursor = end;
	}

	return {
		tzForAvailability,
		bufferMinutes,
		dayOpen,
		dayEnd,
		slots,
		dayStartUtc: dayOpen.toUTC().toJSDate(),
		dayEndUtc: dayEnd.toUTC().toJSDate(),
	};
}

export function slotOverlapsBusy(
	slot: AvailabilitySlot,
	busy: BusySlot[],
	bufferMinutes: number,
) {
	const start = DateTime.fromISO(slot.start_at_utc, { zone: "utc" });
	const end = DateTime.fromISO(slot.end_at_utc, { zone: "utc" });
	return busy.some((b) => {
		const bStart = DateTime.fromISO(b.startUtc, { zone: "utc" }).minus({
			minutes: bufferMinutes,
		});
		const bEnd = DateTime.fromISO(b.endUtc, { zone: "utc" }).plus({
			minutes: bufferMinutes,
		});
		return start < bEnd && end > bStart;
	});
}

export function activeOccupancy(now: Date): Prisma.BookingWhereInput {
	return {
		OR: [
			{ status: "confirmed" },
			{
				status: { in: ["hold", "pending_verify"] },
				hold: { is: { expires_at_utc: { gt: now } } },
			},
		],
	};
}
