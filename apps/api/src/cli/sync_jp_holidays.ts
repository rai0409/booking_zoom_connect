import { PrismaClient, Prisma } from "@prisma/client";

const prisma = new PrismaClient();

type PublicBusinessHours = {
  weekly?: Record<string, unknown>;
  closed_dates?: string[];
  use_jp_holidays?: boolean;
  [key: string]: unknown;
};

function readArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx < 0) return undefined;
  return process.argv[idx + 1];
}

function isYmd(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value);
}

function normalizeClosedDates(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  const normalized = values.filter((v): v is string => typeof v === "string" && isYmd(v));
  return [...new Set(normalized)].sort();
}

async function fetchJpHolidayDates(year: number): Promise<string[]> {
  const sourceUrlTemplate = process.env.JP_HOLIDAYS_SOURCE_URL;
  if (!sourceUrlTemplate) {
    // Stub fallback: inject pre-fetched JSON from env until a permanent source is selected.
    // Replacement point: set JP_HOLIDAYS_SOURCE_URL (for example with {year} placeholder)
    // or keep passing JP_HOLIDAYS_JSON for offline/manual operations.
    const fromJson = process.env.JP_HOLIDAYS_JSON;
    if (!fromJson) return [];
    const parsed = JSON.parse(fromJson);
    return normalizeClosedDates(parsed);
  }

  const url = sourceUrlTemplate.replace(/\{year\}/g, String(year));
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`holiday fetch failed: ${res.status} ${res.statusText}`);
  }

  const body = await res.json();
  if (Array.isArray(body)) {
    return normalizeClosedDates(body);
  }
  if (body && typeof body === "object") {
    const dates = Object.keys(body as Record<string, unknown>);
    return normalizeClosedDates(dates);
  }
  return [];
}

async function main() {
  const tenantSlug = readArg("--tenant") ?? "acme";
  const yearArg = readArg("--year");
  const year = yearArg ? Number(yearArg) : new Date().getUTCFullYear();
  if (!Number.isInteger(year) || year < 2000 || year > 2100) {
    throw new Error("--year must be an integer between 2000 and 2100");
  }

  const tenant = await prisma.tenant.findUnique({
    where: { slug: tenantSlug },
    select: { id: true, slug: true, public_business_hours: true }
  });
  if (!tenant) {
    throw new Error(`tenant not found: ${tenantSlug}`);
  }

  const fetched = await fetchJpHolidayDates(year);
  const current = ((tenant.public_business_hours ?? {}) as PublicBusinessHours) || {};
  const mergedClosedDates = [...new Set([...normalizeClosedDates(current.closed_dates), ...fetched])].sort();

  const nextBusinessHours: PublicBusinessHours = {
    ...current,
    closed_dates: mergedClosedDates,
    use_jp_holidays: true
  };

  await prisma.tenant.update({
    where: { id: tenant.id },
    data: {
      public_business_hours: nextBusinessHours as Prisma.InputJsonValue
    }
  });

  console.log(JSON.stringify({ tenant: tenant.slug, year, merged_closed_dates: mergedClosedDates.length }, null, 2));
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
