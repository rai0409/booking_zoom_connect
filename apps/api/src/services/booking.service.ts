import {activeOccupancy,parseBusinessHours,buildAvailabilityContext,slotOverlapsBusy} from "./slot-policy";
import { slotTransaction } from "./slot-lock";
import { ServiceUnavailableException } from "@nestjs/common";
import { Injectable, BadRequestException, ConflictException, ForbiddenException, NotFoundException, UnauthorizedException } from "@nestjs/common";
import { Prisma, BookingStatus } from "@prisma/client";
import { GraphClient } from "../clients/graph.client";
import { config } from "../config";
import { GraphMailSender } from "../mail/graph-mail-sender";
import { MailSender } from "../mail/mail-sender";
import { ZoomClient } from "../clients/zoom.client";
import { prisma } from "../prisma";
import { parseIsoToUtc, utcNow, toIsoUtc } from "../utils/time";
import { signBookingToken, verifyBookingToken, TokenPurpose } from "../utils/jwt";
import { DateTime } from "luxon";
import { log } from "../utils/logger";
import { randomUUID, createHash } from "node:crypto";

function fingerprint(parts: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

const CALENDAR_MAX_AGE_MS = 15_000;
const CANCEL_DEADLINE_HOURS = 24;
const bookingUuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

type ActionReceipt = {
  status:string; booking_id:string; start_at_utc:string;
  old_start_at_utc?:string; old_end_at_utc?:string; new_start_at_utc?:string; new_end_at_utc?:string;
};

type AvailabilitySlot = { start_at_utc: string; end_at_utc: string };
type BusySlot = { startUtc: string; endUtc: string };
type BookingMode = "online" | "offline";
type PublicHoldResponse = {
  booking_id: string;
  id: string;
  status: BookingStatus;
  start_at_utc: string;
  end_at_utc: string;
  hold: { expires_at_utc: string } | null;
};

type PublicSalesperson = { id: string; display_name: string; timezone: string };
type ListBookingsInternalParams = { from?: string; to?: string; limit?: number; includeEvents?: boolean };
type InternalBookingEvent = { type: string; occurred_at_utc: string; meta_json: unknown };
type InternalBookingListItem = {
  id: string;
  status: BookingStatus;
  start_at_utc: string;
  end_at_utc: string;
  booking_mode: string | null;
  public_notes: string | null;
  customer: { email: string; name: string | null; company: string | null };
  salesperson: { display_name: string; timezone: string };
  meeting: { provider: string; join_url?: string } | null;
  events?: InternalBookingEvent[];
};

const AVAIL_DEBUG_SALESPERSON_ID = "63d22e6c-1ab3-4306-a9b2-dac9767fa528";
const AVAIL_DEBUG_DATE = "2026-03-16";

function shouldDebugAvailability(params: { salespersonId?: string | null; date: string }) {
  return !config.security.production && params.salespersonId === AVAIL_DEBUG_SALESPERSON_ID && params.date === AVAIL_DEBUG_DATE;
}

function logAvailabilityDebug(tag: string, meta: Record<string, unknown>) {
  log("info", tag, { tag, ...meta });
}

function serializeAvailabilitySlots(slots: AvailabilitySlot[]) {
  return slots.map((slot) => ({ start: slot.start_at_utc, end: slot.end_at_utc }));
}

function serializeBusySlots(busy: BusySlot[]) {
  return busy.map((slot) => ({ start: slot.startUtc, end: slot.endUtc }));
}

@Injectable()
export class BookingService {
  private graph = new GraphClient();
  private zoom = new ZoomClient();
  private mailSender: MailSender = new GraphMailSender(this.graph);
  private readonly holdTtlMinutes = config.security.holdTtlMinutes;
  private calcHoldExpiresAtUtc(nowUtc: Date): Date {
    return DateTime.fromJSDate(nowUtc, { zone: "utc" }).plus({ minutes: this.holdTtlMinutes }).toUTC().toJSDate();
  }

  private buildCancelUrl(tenantSlug: string, bookingId: string, token: string): string {
    const url = new URL(
      `/public/${encodeURIComponent(tenantSlug)}/cancel`,
      `${config.baseUrl.replace(/\/$/, "")}/`
    );
    url.searchParams.set("booking_id", bookingId);
    url.searchParams.set("token", token);
    return url.toString();
  }

  private buildRescheduleUrl(tenantSlug: string, bookingId: string, token: string): string {
    const url = new URL(
      `/public/${encodeURIComponent(tenantSlug)}/reschedule`,
      `${config.baseUrl.replace(/\/$/, "")}/`
    );
    url.searchParams.set("booking_id", bookingId);
    url.searchParams.set("token", token);
    return url.toString();
  }

  private buildPublicBookingUrl(tenantSlug: string, params: Record<string, string>): string {
    const url = new URL(`/public/${tenantSlug}`, `${config.baseUrl.replace(/\/$/, "")}/`);
    Object.entries(params).forEach(([key, value]) => url.searchParams.set(key, value));
    return url.toString();
  }

  private buildVerifyUrl(tenantSlug: string, token: string): string {
    const url = new URL(
      `/public/${encodeURIComponent(tenantSlug)}/confirm`,
      `${config.baseUrl.replace(/\/$/, "")}/`
    );
    url.searchParams.set("token", token);
    return url.toString();
  }

  private buildEventSubject(): string {
    return "Appointment";
  }

  private buildEventBody(): string {
    // Outlook event must not contain internal details.
    return "Appointment";
  }

  private buildConfirmationEmail(params: {
    startIsoUtc: string;
    endIsoUtc: string;
    timezone: string;
    bookingMode: BookingMode;
    zoomJoinUrl?: string | null;
    locationText?: string | null;
    cancelUrl: string;
    rescheduleUrl: string;
  }): { subject: string; body: string } {
    const startLocal = DateTime.fromISO(params.startIsoUtc, { zone: "utc" })
      .setZone(params.timezone)
      .toFormat("yyyy-LL-dd HH:mm");
    const endLocal = DateTime.fromISO(params.endIsoUtc, { zone: "utc" })
      .setZone(params.timezone)
      .toFormat("HH:mm");

    const lines: string[] = [];
    lines.push("Your appointment is confirmed.");
    lines.push(`Date/Time: ${startLocal} - ${endLocal} (${params.timezone})`);
    if (params.bookingMode === "online") {
      lines.push(`Online meeting: ${params.zoomJoinUrl || "Link will be shared separately."}`);
    } else {
      lines.push(`Location: ${params.locationText || "Details will be shared separately."}`);
    }
    lines.push(`Cancel: ${params.cancelUrl}`);
    lines.push(`Reschedule: ${params.rescheduleUrl}`);

    return {
      subject: "Appointment confirmed",
      body: lines.join("\n")
    };
  }

  private buildCustomerActionLinks(tenantSlug: string, bookingId: string, tenantId: string, startAtUtc: Date) {
    const exp = Math.floor(DateTime.fromJSDate(startAtUtc, { zone: "utc" }).toSeconds());
    const now = exp;
    const cancelToken = this.issueToken(bookingId, tenantId, "cancel", exp, `cancel-${bookingId}-${now}`);
    const rescheduleToken = this.issueToken(bookingId, tenantId, "reschedule", exp, `reschedule-${bookingId}-${now}`);
    return {
      cancelUrl: this.buildCancelUrl(tenantSlug, bookingId, cancelToken),
      rescheduleUrl: this.buildRescheduleUrl(tenantSlug, bookingId, rescheduleToken)
    };
  }

  async buildCustomerLinksInternal(tenantSlug: string, bookingId: string) {
    const tenant = await prisma.tenant.findUnique({
      where: { slug: tenantSlug },
      select: { id: true }
    });
    if (!tenant) throw new NotFoundException("Tenant not found");

    const booking = await prisma.booking.findFirst({
      where: { id: bookingId, tenant_id: tenant.id },
      select: { id: true, start_at_utc: true }
    });
    if (!booking) throw new NotFoundException("Booking not found");

    const links = this.buildCustomerActionLinks(tenantSlug, booking.id, tenant.id, booking.start_at_utc);
    return { booking_id: booking.id, cancel_url: links.cancelUrl, reschedule_url: links.rescheduleUrl };
  }

  private canPatchGraphEvent(tenant: { m365_tenant_id: string | null }, booking: {
    graph_event?: { organizer_user_id: string; event_id: string } | null;
  }) {
    return (
      process.env.GRAPH_ENABLED !== "0" &&
      !!tenant.m365_tenant_id &&
      !!booking.graph_event?.organizer_user_id &&
      !!booking.graph_event?.event_id
    );
  }

  private async patchGraphEventTimesBestEffort(params: {
    tenantId: string;
    m365TenantId: string;
    bookingId: string;
    organizerUserId: string;
    eventId: string;
    startUtc: Date;
    endUtc: Date;
    action: string;
  }) {
    try {
      const patched = await this.graph.updateEventTimes(
        params.m365TenantId,
        params.organizerUserId,
        params.eventId,
        {
          startUtc: toIsoUtc(params.startUtc),
          endUtc: toIsoUtc(params.endUtc)
        }
      );
      await prisma.$transaction(async (tx) => {
        await tx.graphEvent.update({
          where: { booking_id: params.bookingId },
          data: {
            etag: patched.etag,
            updated_at: utcNow()
          }
        });
        await tx.booking.update({
          where: { id: params.bookingId },
          data: { customer_reinvite_required: false }
        });
      });
    } catch (e) {
      const err = e instanceof Error ? e.message : String(e);
      log("warn", "graph_patch_failed", {
        action: params.action,
        bookingId: params.bookingId,
        organizerUserId: params.organizerUserId,
        eventId: params.eventId,
        err
      });
      await prisma.$transaction(async (tx) => {
        await tx.booking.update({
          where: { id: params.bookingId },
          data: { customer_reinvite_required: true }
        });
        await tx.trackingEvent.create({
          data: {
            tenant_id: params.tenantId,
            booking_id: params.bookingId,
            type: "graph.patch_failed",
            occurred_at_utc: utcNow(),
            meta_json: {
              action: params.action,
              booking_id: params.bookingId,
              organizer_user_id: params.organizerUserId,
              event_id: params.eventId,
              error: err
            }
          }
        });
      });
    }
  }

  private normalizeBookingMode(mode: string | undefined): BookingMode {
    if (!mode || mode === "online") return "online";
    if (mode === "offline") return "offline";
    throw new BadRequestException("booking_mode must be 'online' or 'offline'");
  }

  private normalizePublicNotes(notes: string | undefined): string | null {
    if (!notes) return null;
    const oneLine = notes.replace(/\r?\n/g, " ").trim().replace(/\s+/g, " ");
    return oneLine ? oneLine.slice(0, 500) : null;
  }

  private async ensureGraphEventForConfirmedBookingBestEffort(params: {
    tenantSlug: string;
    tenant: { id: string; m365_tenant_id: string | null };
    booking: {
      id: string;
      start_at_utc: Date;
      end_at_utc: Date;
      customer: { email: string };
      salesperson: { graph_user_id: string | null; timezone: string };
      graph_event: { event_id: string } | null;
    };
  }) {
    if (process.env.GRAPH_ENABLED === "0") return;
    if (!params.tenant.m365_tenant_id || !params.booking.salesperson.graph_user_id) return;
    if (params.booking.graph_event?.event_id) return;

    try {
      const created = await this.graph.createEvent(params.tenant.m365_tenant_id, {
        organizerUserId: params.booking.salesperson.graph_user_id,
        subject: this.buildEventSubject(),
        startUtc: toIsoUtc(params.booking.start_at_utc),
        endUtc: toIsoUtc(params.booking.end_at_utc),
        timezone: params.booking.salesperson.timezone,
        attendeeEmail: params.booking.customer.email,
        body: this.buildEventBody(),
        transactionId: `booking:${params.booking.id}`
      });

      await prisma.graphEvent.upsert({
        where: { booking_id: params.booking.id },
        create: {
          booking_id: params.booking.id,
          organizer_user_id: params.booking.salesperson.graph_user_id,
          event_id: created.eventId,
          iCalUId: created.iCalUId,
          etag: created.etag,
          updated_at: utcNow()
        },
        update: {
          organizer_user_id: params.booking.salesperson.graph_user_id,
          event_id: created.eventId,
          iCalUId: created.iCalUId,
          etag: created.etag,
          updated_at: utcNow()
        }
      });
    } catch (e) {
      log("warn", "confirm_graph_create_failed", {
        tenantSlug: params.tenantSlug,
        bookingId: params.booking.id,
        err: e instanceof Error ? e.message : String(e)
      });
    }
  }

  private async runPostConfirmBestEffort(tenantSlug: string, bookingId: string) {
    const tenant = await prisma.tenant.findUnique({
      where: { slug: tenantSlug },
      select: { id: true, m365_tenant_id: true, public_location_text: true }
    });
    if (!tenant) return;

    const booking = await prisma.booking.findFirst({
      where: { id: bookingId, tenant_id: tenant.id },
      include: {
        customer: true,
        salesperson: true,
        meeting: true,
        graph_event: true
      }
    });
    if (!booking || booking.status !== "confirmed" || !booking.customer || !booking.salesperson) return;

    await this.ensureGraphEventForConfirmedBookingBestEffort({
      tenantSlug,
      tenant,
      booking: {
        id: booking.id,
        start_at_utc: booking.start_at_utc,
        end_at_utc: booking.end_at_utc,
        customer: { email: booking.customer.email },
        salesperson: {
          graph_user_id: booking.salesperson.graph_user_id,
          timezone: booking.salesperson.timezone
        },
        graph_event: booking.graph_event
      }
    });

    await this.sendConfirmationEmailBestEffort({
      tenantSlug,
      tenant,
      booking,
      zoomJoinUrl: booking.meeting?.join_url ?? null
    });
  }

  private parseInternalDateParam(value: string | undefined, name: "from" | "to"): Date | undefined {
    if (!value) return undefined;
    const dt = DateTime.fromISO(value, { setZone: true });
    if (!dt.isValid) {
      throw new BadRequestException(`${name} must be a valid ISO-8601 datetime`);
    }
    return dt.toUTC().toJSDate();
  }

  private parseInternalLimit(limit: number | undefined): number {
    if (limit === undefined) return 100;
    if (!Number.isFinite(limit)) throw new BadRequestException("limit must be a number");
    const parsed = Math.floor(limit);
    return Math.max(1, Math.min(500, parsed));
  }

  // ---- Public boundary (tenant gate) ----
  private async getPublicTenantOrThrow(tenantSlug: string) {
    const tenant = await prisma.tenant.findUnique({
      where: { slug: tenantSlug },
      select: { id: true, public_booking_enabled: true }
    });
    // Boundary: if disabled, behave as not found (do not leak existence)
    if (!tenant || !tenant.public_booking_enabled) throw new NotFoundException("Tenant not found");
    return tenant;
  }

  async getAvailabilityPublic(tenantSlug: string, salespersonId: string | undefined, date: string, requestId?: string) {
    await this.getPublicTenantOrThrow(tenantSlug);
    log("info", "availability_requested", { tenantSlug, requestId, salespersonId: salespersonId ?? null, date });
    try {
      return await this.getAvailability(tenantSlug, salespersonId, date);
    } catch (error) {
      log("error", "availability_failed", {
        tenantSlug,
        requestId,
        salespersonId: salespersonId ?? null,
        date,
        err: error instanceof Error ? error.message : String(error)
      });
      throw error;
    }
  }

  async listSalespersonsPublic(tenantSlug: string): Promise<PublicSalesperson[]> {
    const tenant = await this.getPublicTenantOrThrow(tenantSlug);
    return prisma.salesperson.findMany({
      where: { tenant_id: tenant.id, active: true },
      orderBy: { display_name: "asc" },
      select: { id: true, display_name: true, timezone: true }
    });
  }

  async createHoldPublic(
    tenantSlug: string,
    payload: {
      salesperson_id?: string;
      start_at: string;
      end_at: string;
      booking_mode?: string;
      public_notes?: string;
      customer: { email: string; name?: string; company?: string };
    },
    idempotencyKey: string,
    requestId?: string
  ): Promise<PublicHoldResponse> {
    await this.getPublicTenantOrThrow(tenantSlug);
    const booking = await this.createHold(tenantSlug, payload, idempotencyKey, requestId);
    return {
      booking_id: booking.id,
      id: booking.id,
      status: booking.status,
      start_at_utc: toIsoUtc(booking.start_at_utc),
      end_at_utc: toIsoUtc(booking.end_at_utc),
      hold: booking.hold ? { expires_at_utc: toIsoUtc(booking.hold.expires_at_utc) } : null
    };
  }

  async sendVerificationPublic(tenantSlug: string, bookingId: string, idempotencyKey: string, requestId?: string) {
    await this.getPublicTenantOrThrow(tenantSlug);
    const result = await this.sendVerification(tenantSlug, bookingId, idempotencyKey, requestId);
    return { status: result.status };
  }

  async previewPublicLink(slug: string, action: "confirm" | "cancel" | "reschedule", token?: string, id?: string) {
    const invalid = { state: "invalid" };
    if (!token) return invalid;
    let claims;
    try {
      claims = verifyBookingToken(token);
    } catch (error) {
      return { state: error instanceof Error && error.name === "TokenExpiredError" ? "expired" : "invalid" };
    }
    const purpose = action === "confirm" ? "verify" : action;
    if (claims.purpose !== purpose || !bookingUuid.test(claims.booking_id) || !bookingUuid.test(claims.tenant_id)
      || (action !== "confirm" && claims.booking_id !== id)) return invalid;
    const tenant = await this.getPublicTenantOrThrow(slug);
    if (tenant.id !== claims.tenant_id) return invalid;
    if (claims.generation === undefined) return { state: "legacy" };
    if (claims.generation !== claims.booking_id) return invalid;
    const booking = await prisma.booking.findFirst({
      where: { id: claims.booking_id, tenant_id: tenant.id },
      select: { status: true, verify_token_jti: true, hold: true, email_verified_at: true,
        start_at_utc: true, booking_mode: true }
    });
    if (!booking) return invalid;
    if (action === "confirm") {
      if (booking.status === "confirmed" && booking.email_verified_at) return { state: "completed" };
      if (booking.status === "expired") return { state: "expired" };
      if (booking.status !== "pending_verify" || booking.verify_token_jti !== claims.jti) return invalid;
      if (!booking.hold || booking.hold.expires_at_utc <= utcNow()) return { state: "expired" };
    } else {
      if (action === "cancel" && booking.status === "canceled") return { state: "completed" };
      if (booking.status !== "confirmed") return invalid;
      if (booking.start_at_utc.getTime() - CANCEL_DEADLINE_HOURS * 3600000 < Date.now()) return { state: "expired" };
    }
    return { state: "ready", start: booking.start_at_utc.toISOString(), mode: booking.booking_mode };
  }

  async requestLegacyRecovery(tenantSlug: string, token: string, attempt?: string) {
    const accepted = { status: "accepted" };
    let claims;
    try {
      claims = verifyBookingToken(token);
    } catch {
      return accepted;
    }
    if (claims.generation !== undefined || !bookingUuid.test(claims.booking_id) || !bookingUuid.test(claims.tenant_id)) return accepted;
    const booking = await prisma.booking.findFirst({
      where: { id: claims.booking_id, tenant_id: claims.tenant_id,
        tenant: { slug: tenantSlug, public_booking_enabled: true } },
      include: { customer: true, tenant: true, hold: true }
    });
    if (!booking || !booking.tenant.m365_tenant_id || process.env.GRAPH_ENABLED === "0") return accepted;
    const key = fingerprint(["recover", token, attempt ?? Math.floor(Date.now() / 60000)]);
    if (claims.purpose === "verify") {
      if (booking.hold && booking.hold.expires_at_utc > utcNow() &&
          ["hold", "pending_verify"].includes(booking.status)) {
        try {
          await this.sendVerification(tenantSlug, booking.id, key);
        } catch (error) {
          if (!(error instanceof ConflictException)) throw error;
        }
      }
    } else if (booking.status === "confirmed" && booking.start_at_utc > utcNow()) {
      // Reserve the request before dispatch. An accepted receipt does not assert delivery.
      const receipt = await prisma.idempotencyKey.createMany({
        data: [{ tenant_id: booking.tenant_id, scope: "recover", key, booking_id: booking.id,
          request_hash: key, response: accepted }],
        skipDuplicates: true
      });
      if (!receipt.count) return accepted;
      const links = this.buildCustomerActionLinks(tenantSlug, booking.id, booking.tenant_id, booking.start_at_utc);
      try {
        await this.mailSender.send({ m365TenantId: booking.tenant.m365_tenant_id, to: booking.customer.email,
          subject: "予約操作リンクの再発行", body: `変更: ${links.rescheduleUrl}\n取消: ${links.cancelUrl}` });
      } catch {
        log("warn", "booking_recovery_mail_failed");
      }
    }
    return accepted;
  }

  async confirmBookingPublic(tenantSlug: string, token: string, idempotencyKey: string, requestId?: string) {
    const tenant = await this.getPublicTenantOrThrow(tenantSlug);
    const booking = await this.confirmBooking(tenantSlug, token, idempotencyKey, requestId);
    if (!booking) throw new NotFoundException("Booking not found");
    const links = this.buildCustomerActionLinks(tenantSlug, booking.id, tenant.id, booking.start_at_utc);
    return { status: "confirmed", booking_id: booking.id, cancel_url: links.cancelUrl, reschedule_url: links.rescheduleUrl };
  }
  async cancelBookingPublic(tenantSlug: string, bookingId: string, token: string, idempotencyKey: string, requestId?: string) {
    await this.getPublicTenantOrThrow(tenantSlug);
    return this.cancelBooking(tenantSlug, bookingId, token, idempotencyKey, requestId);
  }

  async rescheduleBookingPublic(
    tenantSlug: string,
    bookingId: string,
    token: string,
    payload: { new_start_at: string; new_end_at: string },
    idempotencyKey: string,
    requestId?: string
  ) {
    await this.getPublicTenantOrThrow(tenantSlug);
    return this.rescheduleBooking(tenantSlug, bookingId, token, payload, idempotencyKey, requestId);
  }

  private verifyBookingTokenOrThrow(token: string, expiredMsg = "token expired") {
    try {
      return verifyBookingToken(token);
    } catch (e: any) {
      if (e?.name === "TokenExpiredError") throw new UnauthorizedException(expiredMsg);
      throw new UnauthorizedException("invalid token");
    }
  }
  private async getGraphBusyMap(params: {
    tenantSlug: string;
    tenantId: string;
    m365TenantId: string | null;
    salespersons: Array<{ id: string; graph_user_id: string }>;
    startIso: string;
    endIso: string;
  }) {
    const checkedAt = Date.now();
    const busyBySalesperson = new Map<string, BusySlot[]>();
    for (const salesperson of params.salespersons) {
      busyBySalesperson.set(salesperson.id, []);
    }

    if (process.env.GRAPH_ENABLED === "0") return busyBySalesperson;
    if (!params.m365TenantId) return busyBySalesperson;

    for (const salesperson of params.salespersons) {
      if (!salesperson.graph_user_id) throw new ServiceUnavailableException("Calendar unavailable");
      try {
        const busy = await this.graph.getBusySlots(
          params.m365TenantId,
          salesperson.graph_user_id,
          params.startIso,
          params.endIso
        );
        if(Date.now()-checkedAt>CALENDAR_MAX_AGE_MS) throw new Error("Stale calendar");
        busyBySalesperson.set(salesperson.id, busy);
      } catch {
        throw new ServiceUnavailableException({code:"CALENDAR_UNAVAILABLE",message:"Calendar unavailable"});
      }
    }

    return busyBySalesperson;
  }

  async getAvailability(tenantSlug: string, salespersonId: string | undefined, date: string) {
    if (!date) throw new BadRequestException("date required");

    const tenant = await prisma.tenant.findUnique({ where: { slug: tenantSlug } });
    if (!tenant) throw new NotFoundException("Tenant not found");

    const targetSalespersons = salespersonId
      ? await prisma.salesperson.findMany({
          where: { id: salespersonId, tenant_id: tenant.id, active: true },
          orderBy: { display_name: "asc" },
          select: { id: true, display_name: true, timezone: true, graph_user_id: true }
        })
      : await prisma.salesperson.findMany({
          where: { tenant_id: tenant.id, active: true },
          orderBy: { display_name: "asc" },
          select: { id: true, display_name: true, timezone: true, graph_user_id: true }
        });

    if (salespersonId && targetSalespersons.length === 0) throw new NotFoundException("Salesperson not found");
    if (targetSalespersons.length === 0) return [];

    const debugEnabled = shouldDebugAvailability({ salespersonId, date });
    const tzForAvailability = tenant.public_timezone;
    if (debugEnabled) {
      logAvailabilityDebug("availability_debug_request", {
        tenantSlug,
        tenantId: tenant.id,
        salespersonId: salespersonId ?? null,
        date,
        tzForAvailability,
        nowUtc: toIsoUtc(utcNow())
      });
    }
    const ctx = buildAvailabilityContext(tenant, date, tzForAvailability);
    if (!ctx) return [];
    if (debugEnabled) {
      const hours = parseBusinessHours(tenant);
      const targetLocal = DateTime.fromFormat(date, "yyyy-LL-dd", { zone: tzForAvailability });
      const dayCfg = hours.weekly[targetLocal.setLocale("en").toFormat("ccc").toLowerCase()] || {};
      logAvailabilityDebug("availability_debug_context", {
        tenantSlug,
        tenantId: tenant.id,
        salespersonId: salespersonId ?? null,
        effectiveTimezone: tzForAvailability,
        targetLocalDate: date,
        open: dayCfg.open ?? "09:00",
        close: dayCfg.close ?? "17:00",
        breaks: Array.isArray(dayCfg.breaks) ? dayCfg.breaks : [],
        slotMinutes: hours.slotMinutes,
        bufferMinutes: hours.bufferMinutes,
        leadTimeMinutes: hours.leadTimeMinutes,
        maxDaysAhead: hours.maxDaysAhead
      });
      logAvailabilityDebug("availability_debug_generated_slots", {
        tenantSlug,
        tenantId: tenant.id,
        salespersonId: salespersonId ?? null,
        date,
        count: ctx.slots.length,
        slots: serializeAvailabilitySlots(ctx.slots)
      });
    }
    const now = utcNow();
    const salespersonIds = targetSalespersons.map((s) => s.id);
    const occupied = await prisma.booking.findMany({
      where: {
        tenant_id: tenant.id,
        salesperson_id: { in: salespersonIds },
        start_at_utc: { lt: new Date(+ctx.dayEndUtc + ctx.bufferMinutes*60000) },
        end_at_utc: { gt: new Date(+ctx.dayStartUtc - ctx.bufferMinutes*60000) },
        ...activeOccupancy(now)
      },
      select: {
        id: true,
        salesperson_id: true,
        status: true,
        start_at_utc: true,
        end_at_utc: true,
        hold: { select: { expires_at_utc: true } }
      }
    });
    if (debugEnabled) {
      logAvailabilityDebug("availability_debug_occupied_bookings", {
        tenantSlug,
        tenantId: tenant.id,
        salespersonId: salespersonId ?? null,
        date,
        count: occupied.length,
        bookings: occupied.map((row) => ({
          id: row.id,
          status: row.status,
          startAtUtc: DateTime.fromJSDate(row.start_at_utc, { zone: "utc" }).toISO(),
          endAtUtc: DateTime.fromJSDate(row.end_at_utc, { zone: "utc" }).toISO(),
          holdExpiresAt: row.hold?.expires_at_utc
            ? DateTime.fromJSDate(row.hold.expires_at_utc, { zone: "utc" }).toISO()
            : null
        }))
      });
    }

    const dbBusyBySalesperson = new Map<string, BusySlot[]>();
    for (const salesperson of targetSalespersons) {
      dbBusyBySalesperson.set(salesperson.id, []);
    }
    for (const row of occupied) {
      const items = dbBusyBySalesperson.get(row.salesperson_id) || [];
      items.push({
        startUtc: DateTime.fromJSDate(row.start_at_utc, { zone: "utc" }).toISO() || "",
        endUtc: DateTime.fromJSDate(row.end_at_utc, { zone: "utc" }).toISO() || ""
      });
      dbBusyBySalesperson.set(row.salesperson_id, items);
    }
    const debugDbFilteredSlots =
      debugEnabled && salespersonId
        ? ctx.slots.filter((slot) => !slotOverlapsBusy(slot, dbBusyBySalesperson.get(salespersonId) || [], ctx.bufferMinutes))
        : null;
    if (debugEnabled && debugDbFilteredSlots) {
      logAvailabilityDebug("availability_debug_after_booking_filter", {
        tenantSlug,
        tenantId: tenant.id,
        salespersonId: salespersonId ?? null,
        date,
        count: debugDbFilteredSlots.length,
        slots: serializeAvailabilitySlots(debugDbFilteredSlots)
      });
    }

    const graphBusyBySalesperson = await this.getGraphBusyMap({
      tenantSlug,
      tenantId: tenant.id,
      m365TenantId: tenant.m365_tenant_id,
      salespersons: targetSalespersons.map((s) => ({ id: s.id, graph_user_id: s.graph_user_id })),
      startIso: ctx.dayOpen.minus({minutes:ctx.bufferMinutes}).toUTC().toISO() || "",
      endIso: ctx.dayEnd.plus({minutes:ctx.bufferMinutes}).toUTC().toISO() || ""
    });
    if (debugEnabled && salespersonId) {
      const debugGraphBusy = graphBusyBySalesperson.get(salespersonId) || [];
      logAvailabilityDebug("availability_debug_graph_busy", {
        tenantSlug,
        tenantId: tenant.id,
        salespersonId,
        date,
        count: debugGraphBusy.length,
        busy: serializeBusySlots(debugGraphBusy)
      });
      const debugAfterGraphSlots = (debugDbFilteredSlots || ctx.slots).filter(
        (slot) => !slotOverlapsBusy(slot, debugGraphBusy, ctx.bufferMinutes)
      );
      logAvailabilityDebug("availability_debug_after_graph_filter", {
        tenantSlug,
        tenantId: tenant.id,
        salespersonId,
        date,
        count: debugAfterGraphSlots.length,
        slots: serializeAvailabilitySlots(debugAfterGraphSlots)
      });
    }

    const slots = ctx.slots.filter((slot) =>
      targetSalespersons.some((salesperson) => {
        const graphBusy = graphBusyBySalesperson.get(salesperson.id) || [];
        if (slotOverlapsBusy(slot, graphBusy, ctx.bufferMinutes)) return false;
        const dbBusy = dbBusyBySalesperson.get(salesperson.id) || [];
        if (slotOverlapsBusy(slot, dbBusy, ctx.bufferMinutes)) return false;
        return true;
      })
    );

    if (debugEnabled) {
      logAvailabilityDebug("availability_debug_final_slots", {
        tenantSlug,
        tenantId: tenant.id,
        salespersonId: salespersonId ?? null,
        date,
        count: slots.length,
        slots: serializeAvailabilitySlots(slots)
      });
    }
    return slots;
  }

  private async snapshot(tenant: {id:string;slug:string;m365_tenant_id:string|null;public_business_hours:Prisma.JsonValue},
    staff:{id:string;graph_user_id:string}[], start:Date,end:Date) {
    const padding = parseBusinessHours(tenant).bufferMinutes*60000;
    const checked = Date.now();
    const map = await this.getGraphBusyMap({tenantSlug:tenant.slug,tenantId:tenant.id,m365TenantId:tenant.m365_tenant_id,
      salespersons:staff,startIso:new Date(+start-padding).toISOString(),endIso:new Date(+end+padding).toISOString()}).catch(()=>null);
    return (current:typeof tenant, person:typeof staff[number], from:Date,to:Date) => {
      if (process.env.GRAPH_ENABLED==="0") return false;
      if (!current.m365_tenant_id && !tenant.m365_tenant_id) return false;
      const busy = map?.get(person.id);
      if (!busy || Date.now()-checked>CALENDAR_MAX_AGE_MS || current.m365_tenant_id!==tenant.m365_tenant_id ||
          !staff.some(p=>p.id===person.id && p.graph_user_id===person.graph_user_id) ||
          +start!==+from || +end!==+to || parseBusinessHours(current).bufferMinutes*60000!==padding)
        throw new ServiceUnavailableException({code:"CALENDAR_UNAVAILABLE",message:"Calendar unavailable"});
      return slotOverlapsBusy({start_at_utc:from.toISOString(),end_at_utc:to.toISOString()},busy,padding/60000);
    };
  }

  private slotPadding(tenant:{public_timezone:string;public_business_hours:Prisma.JsonValue},start:Date,end:Date){
    const date=DateTime.fromJSDate(start,{zone:tenant.public_timezone}).toISODate();
    const ctx=date && buildAvailabilityContext(tenant,date,tenant.public_timezone);
    if (!ctx || !ctx.slots.some(s=>Date.parse(s.start_at_utc)===+start && Date.parse(s.end_at_utc)===+end))
      throw new BadRequestException({code:"INVALID_SLOT",message:"Invalid slot"});
    return ctx.bufferMinutes*60000;
  }

  private async occupied(tx: Prisma.TransactionClient, tenantId:string, salespersonId:string, start:Date,end:Date, except?:string) {
    const tenant=await tx.tenant.findUniqueOrThrow({where:{id:tenantId}});
    if (!tenant.public_booking_enabled) throw new NotFoundException("Tenant not found");
    const pad=this.slotPadding(tenant,start,end);
    const now=utcNow();
    // Retire stale rows before an exact-key move or insert hits the partial unique index.
    const stale=await tx.booking.findMany({where:{tenant_id:tenantId,salesperson_id:salespersonId,
      start_at_utc:start,end_at_utc:end,status:{in:["hold","pending_verify"]},hold:{is:{expires_at_utc:{lte:now}}}},
      select:{id:true}});
    for(const {id} of stale) await this.release(tx,id);
    return tx.booking.findFirst({where:{tenant_id:tenantId,salesperson_id:salespersonId,id:except?{not:except}:undefined,
      start_at_utc:{lt:new Date(+end+pad)},end_at_utc:{gt:new Date(+start-pad)},
      ...activeOccupancy(now)
    },select:{id:true}});
  }

  private async release(tx: Prisma.TransactionClient,id:string) {
    const result=await tx.booking.updateMany({where:{id,status:{in:["hold","pending_verify"]},
      hold:{is:{expires_at_utc:{lte:utcNow()}}}},data:{status:"expired",verify_token_jti:null}});
    if(result.count) await tx.hold.delete({where:{booking_id:id}});
    return result.count;
  }

  private async tryCreateHoldForSalespersonTx(
    tx: Prisma.TransactionClient,
    params: {
      tenantId: string;
      salespersonId: string;
      customerId: string;
      requestHash: string;
      startAt: Date;
      endAt: Date;
      idempotencyKey: string;
      bookingMode: BookingMode;
      publicNotes: string | null;
    }
  ) {
    if (await this.occupied(tx,params.tenantId,params.salespersonId,params.startAt,params.endAt)) return null;
    const expiresAtUtc=this.calcHoldExpiresAtUtc(utcNow());

    return tx.booking.create({
      data: {
        tenant_id: params.tenantId,
        salesperson_id: params.salespersonId,
        customer_id: params.customerId,
        start_at_utc: params.startAt,
        end_at_utc: params.endAt,
        booking_mode: params.bookingMode,
        public_notes: params.publicNotes,
        status: BookingStatus.hold,
        idempotency_key: params.idempotencyKey,
        hold_request_hash: params.requestHash,
        hold: {
          create: {
            expires_at_utc: expiresAtUtc
          }
        }
      } as any,
      include: { hold: true }
    });
  }

  async createHold(
    tenantSlug: string,
    payload: {
      salesperson_id?: string;
      start_at: string;
      end_at: string;
      booking_mode?: string;
      public_notes?: string;
      customer: { email: string; name?: string; company?: string };
    },
    idempotencyKey: string,
    requestId?: string
  ) {
    if (!idempotencyKey) throw new BadRequestException("Idempotency-Key required");
    const tenant = await prisma.tenant.findUnique({ where: { slug: tenantSlug } });
    if (!tenant) throw new NotFoundException("Tenant not found");
    log("info", "hold_requested", { tenantSlug, requestId, salespersonId: payload.salesperson_id ?? null });

    const startAt = parseIsoToUtc(payload.start_at);
    const endAt = parseIsoToUtc(payload.end_at);
    if (endAt <= startAt) throw new BadRequestException("invalid slot range");

    const bookingMode = this.normalizeBookingMode(payload.booking_mode);
    const publicNotes = this.normalizePublicNotes(payload.public_notes);

    const requestHash = fingerprint([tenant.id, payload.salesperson_id ?? null, startAt.toISOString(), endAt.toISOString(),
      bookingMode, publicNotes, payload.customer.email, payload.customer.name ?? null, payload.customer.company ?? null]);

    const availableSalespersons = await prisma.salesperson.findMany({
      where: {
        tenant_id: tenant.id,
        active: true,
        ...(payload.salesperson_id ? { id: payload.salesperson_id } : {})
      },
      orderBy: { display_name: "asc" },
      select: { id: true, display_name: true, timezone: true, graph_user_id: true }
    });

    if (payload.salesperson_id && availableSalespersons.length === 0) {
      throw new NotFoundException("Salesperson not found");
    }
    if (availableSalespersons.length === 0) {
      throw new ConflictException({code:"SLOT_UNAVAILABLE",message:"No active salesperson"});
    }

    // A valid retry returns the original hold without extending its deadline.
    const retry = await prisma.booking.findFirst({
      where: {tenant_id:tenant.id, idempotency_key:idempotencyKey}, select:{id:true}
    });
    if (!retry) this.slotPadding(tenant,startAt,endAt);
    const graphBusy = retry ? null : await this.snapshot(tenant,availableSalespersons,startAt,endAt);
    const booking = await slotTransaction(tenant.id,async tx=>{
        const current=await tx.tenant.findUniqueOrThrow({where:{id:tenant.id}});
        if (!current.public_booking_enabled || current.slug!==tenantSlug) throw new NotFoundException("Tenant not found");
        const existing = await tx.booking.findFirst({
          where: { tenant_id: tenant.id, idempotency_key: idempotencyKey },
          include: { hold: true }
        });
        if (existing) {
          if (existing.hold_request_hash !== requestHash || !existing.hold || existing.hold.expires_at_utc <= utcNow() ||
              !["hold","pending_verify"].includes(existing.status)) throw new ConflictException("Idempotency conflict");
          return {...existing,status:BookingStatus.hold};
        }
        const customer = await tx.customer.upsert({
      where: { tenant_id_email: { tenant_id: tenant.id, email: payload.customer.email } },
      update: {
        name: payload.customer.name,
        company: payload.customer.company
      },
      create: {
        tenant_id: tenant.id,
        email: payload.customer.email,
        name: payload.customer.name,
        company: payload.customer.company
      }
    });

        const ordered = await tx.salesperson.findMany({
          where: {
            tenant_id: tenant.id,
            active: true,
            ...(payload.salesperson_id ? { id: payload.salesperson_id } : {})
          },
          orderBy: { display_name: "asc" },
          select: { id: true, timezone: true, graph_user_id:true }
        });
        if (ordered.length === 0) {
          throw new ConflictException({code:"SLOT_UNAVAILABLE",message:"No active salesperson"});
        }

        let startIndex = 0;
        if (!payload.salesperson_id) {
          const t = await tx.tenant.findUnique({
            where: { id: tenant.id },
            select: { rr_cursor: true }
          });
          startIndex = ((t?.rr_cursor ?? 0) % ordered.length + ordered.length) % ordered.length;
        }

        for (let offset = 0; offset < ordered.length; offset += 1) {
          const idx = payload.salesperson_id ? offset : (startIndex + offset) % ordered.length;
          const salesperson = ordered[idx];

          if (!graphBusy || graphBusy(current,salesperson,startAt,endAt)) {
            continue;
          }

          const created = await this.tryCreateHoldForSalespersonTx(tx, {
            tenantId: tenant.id,
            salespersonId: salesperson.id,
            customerId: customer.id,
            requestHash,
            startAt,
            endAt,
            idempotencyKey,
            bookingMode,
            publicNotes
          });
          if (!created) continue;

          if (!payload.salesperson_id) {
            await tx.tenant.update({
              where: { id: tenant.id },
              data: { rr_cursor: (idx + 1) % ordered.length }
            });
          }
          return created;
        }

        throw new ConflictException({code:"SLOT_UNAVAILABLE",message:"Slot already booked"});
      });
    if (booking.hold) {
      log("info", "hold_created", {
        booking_id: booking.id,
        hold_id: booking.hold.booking_id ?? booking.id,
        created_at_utc: toIsoUtc(booking.created_at),
        expires_at_utc: toIsoUtc(booking.hold.expires_at_utc),
        ttl_minutes: this.holdTtlMinutes,
        salesperson_id: booking.salesperson_id,
        start_at_utc: toIsoUtc(booking.start_at_utc),
        end_at_utc: toIsoUtc(booking.end_at_utc)
      });
    }

    return booking;
  }

  async sendVerification(tenantSlug: string, bookingId: string, idempotencyKey: string, requestId?: string) {

    if (!idempotencyKey) throw new BadRequestException("Idempotency-Key required");

    const tenant = await prisma.tenant.findUnique({ where: { slug: tenantSlug } });
    if (!tenant) throw new NotFoundException("Tenant not found");

    log("info", "verify_email_requested", { tenantSlug, bookingId, requestId });

    const scope = "verify-email";
    const hash = fingerprint([scope,tenant.id,bookingId]);
    const {booking,token,replay} = await slotTransaction(tenant.id,async tx => {
      await this.lockRequest(tx,tenant.id,tenantSlug,idempotencyKey,bookingId);
      const booking = await tx.booking.findFirst({where:{id:bookingId,tenant_id:tenant.id},include:{hold:true,customer:true}});
      if (!booking?.hold || !["hold","pending_verify"].includes(booking.status) || booking.hold.expires_at_utc <= utcNow())
        throw new ConflictException("Verification unavailable");
      const replay = await this.receipt(tx,tenant.id,scope,idempotencyKey,bookingId,hash);
      const jti = booking.verify_token_jti ?? randomUUID();
      const token = this.issueToken(bookingId,tenant.id,"verify",Math.floor(booking.hold.expires_at_utc.getTime()/1000),jti);
      if (!replay) {
        await tx.booking.update({where:{id:bookingId},data:{status:"pending_verify",verify_token_jti:jti}});
        await tx.idempotencyKey.create({data:{tenant_id:tenant.id,scope,key:idempotencyKey,booking_id:bookingId,
          request_hash:hash,response:{status:"sent"}}});
      }
      return {booking,token,replay};
    });
    if (replay) return {status:"sent",token};
    const graphEnabled = process.env.GRAPH_ENABLED !== "0";
    let verifyMailPayload: { m365TenantId: string; to: string; subject: string; body: string } | null = null;
    let verifyMailSkipReason: "graph_disabled" | "tenant_m365_missing" | "verify_payload_build_failed" | null = null;
    if (graphEnabled && tenant.m365_tenant_id) {
      try {
        const verifyUrl = this.buildVerifyUrl(tenantSlug, token);
        verifyMailPayload = {
          m365TenantId: tenant.m365_tenant_id,
          to: booking.customer.email,
          subject: `Booking verification ${booking.id}`,
          body: `Please verify your booking: ${verifyUrl}`
        };
      } catch (e) {

        log("warn", "verify_email_send_prepare_failed", {
          tenantId: tenant.id,
          tenantSlug,
          bookingId: booking.id,
          requestId,
          reason: "verify_payload_build_failed",
          resendCandidate: true,
          err: e instanceof Error ? e.message : String(e)
        });
        verifyMailSkipReason = "verify_payload_build_failed";
      }
    } else {
      verifyMailSkipReason = graphEnabled ? "tenant_m365_missing" : "graph_disabled";
    }



    if (verifyMailPayload) {
      void Promise.resolve()
        .then(() => this.mailSender.send(verifyMailPayload))
        .catch((e) => {
          log("warn", "verify_email_send_failed_async", {
            tenantId: tenant.id,
            tenantSlug,
            bookingId: booking.id,
            requestId,
            reason: "mail_sender_error",
            resendCandidate: true,
            err: e instanceof Error ? e.message : String(e)
          });
        });
    } else {
      log("info", "verify_email_send_skipped", {
        tenantId: tenant.id,
        tenantSlug,
        bookingId: booking.id,
        reason: verifyMailSkipReason ?? "unknown",
        mailSent: false,
        graphEnabled,
        requestId
      });
    }

    return { status: "sent", token };
  }

  private async sendConfirmationEmailBestEffort(params: {
    tenantSlug: string;
    tenant: { id: string; m365_tenant_id: string | null; public_location_text?: string | null };
    booking: {
      id: string;
      start_at_utc: Date;
      end_at_utc: Date;
      booking_mode?: string | null;
      customer: { email: string };
      salesperson: { timezone: string };
    };
    zoomJoinUrl: string | null;
  }) {
    if (process.env.GRAPH_ENABLED === "0" || !params.tenant.m365_tenant_id) {
      log("warn", "confirmation_email_send_skipped", {
        tenant_id: params.tenant.id,
        booking_id: params.booking.id,
        reason: "graph_unavailable"
      });
      await prisma.booking.update({
        where: { id: params.booking.id },
        data: { customer_notify_required: true }
      }).catch(() => {});
      return;
    }
    const links = this.buildCustomerActionLinks(
      params.tenantSlug,
      params.booking.id,
      params.tenant.id,
      params.booking.start_at_utc
    );
    const bookingMode: BookingMode = params.booking.booking_mode === "offline" ? "offline" : "online";
    const email = this.buildConfirmationEmail({
      startIsoUtc: toIsoUtc(params.booking.start_at_utc),
      endIsoUtc: toIsoUtc(params.booking.end_at_utc),
      timezone: params.booking.salesperson.timezone || "Asia/Tokyo",
      bookingMode,
      zoomJoinUrl: params.zoomJoinUrl,
      locationText: params.tenant.public_location_text,
      cancelUrl: links.cancelUrl,
      rescheduleUrl: links.rescheduleUrl
    });

    try {
      await this.mailSender.send({
        m365TenantId: params.tenant.m365_tenant_id,
        to: params.booking.customer.email,
        subject: email.subject,
        body: email.body
      });
      log("info", "confirmation_email_sent", {
        tenant_id: params.tenant.id,
        booking_id: params.booking.id
      });
      await prisma.booking.update({
        where: { id: params.booking.id },
        data: { customer_notify_required: false }
      }).catch(() => {});
    } catch (e) {
      log("warn", "confirmation_email_send_failed", {
        tenant_id: params.tenant.id,
        booking_id: params.booking.id,
        err: e instanceof Error ? e.message : String(e)
      });
      await prisma.booking.update({
        where: { id: params.booking.id },
        data: { customer_notify_required: true }
      }).catch(() => {});
    }
  }

  private async lockRequest(tx: Prisma.TransactionClient, tenantId: string, slug: string, key: string, id: string) {
    if (!key || key.length > 256) throw new BadRequestException("Invalid Idempotency-Key");
    if (!await tx.tenant.findFirst({where:{id:tenantId,slug,public_booking_enabled:true}})) throw new NotFoundException("Tenant not found");
    const rows = await tx.$queryRaw<{id:string}[]>`SELECT id FROM bookings WHERE id=${id}::uuid AND tenant_id=${tenantId}::uuid FOR UPDATE`;
    if (!rows.length) throw new NotFoundException("Booking not found");
  }

  private async receipt(tx: Prisma.TransactionClient, tenantId: string, scope: string, key: string,
    id: string, hash: string) {
    const row = await tx.idempotencyKey.findUnique({where:{tenant_id_scope_key:{tenant_id:tenantId,scope,key}}});
    if (!row) return null;
    if (row.booking_id !== id || row.request_hash !== hash || !row.response ||
        row.created_at.getTime() + 86400000 <= Date.now()) throw new ConflictException("Idempotency conflict");
    return row.response as ActionReceipt;
  }

  private authorize(token: string, purpose: TokenPurpose, tenantId: string, id?: string) {
    const claims = this.verifyBookingTokenOrThrow(token);
    if (claims.purpose !== purpose || claims.tenant_id !== tenantId ||
        (id !== undefined && claims.booking_id !== id) || claims.generation !== claims.booking_id ||
        !bookingUuid.test(claims.booking_id)) {
      throw new ForbiddenException("Invalid token");
    }
    return claims;
  }

  private async applyAuthorizedAction(tenantSlug: string, purpose: TokenPurpose, token: string, key: string,
    target?: string, move?: {start:Date;end:Date}) {
    const tenant = await this.getPublicTenantOrThrow(tenantSlug);
    const claims = this.authorize(token, purpose, tenant.id, target);
    const id = claims.booking_id;
    const scope = purpose === "verify" ? "confirm" : purpose;
    const hash = fingerprint([scope,tenant.id,id,token,move?.start.toISOString(),move?.end.toISOString()]);
    const initial=purpose==="cancel"?null:await prisma.booking.findFirst({where:{id,tenant_id:tenant.id},include:{tenant:true,salesperson:true}});
    const check=initial && await this.snapshot(initial.tenant,[initial.salesperson],move?.start??initial.start_at_utc,move?.end??initial.end_at_utc);
    return slotTransaction(tenant.id,async tx => {
      await this.lockRequest(tx,tenant.id,tenantSlug,key,id);
      this.authorize(token,purpose,tenant.id,id);
      const booking = await tx.booking.findFirstOrThrow({where:{id,tenant_id:tenant.id},
        include:{hold:true,meeting:true,graph_event:true,salesperson:true,tenant:true}});
      const now = utcNow();
      // A consumed verification ticket can only read its own committed receipt.
      const completed = purpose === "verify" ? booking.status === "confirmed" && !!booking.email_verified_at :
        purpose === "cancel" ? booking.status === "canceled" : booking.status === "confirmed";
      const pending = booking.status === "pending_verify" && booking.verify_token_jti === claims.jti &&
        !!booking.hold && booking.hold.expires_at_utc > now;
      if (purpose === "verify" ? !pending && !completed : booking.status !== "confirmed" && !completed)
        throw new ForbiddenException("Invalid token or state");
      const replay = await this.receipt(tx,tenant.id,scope,key,id,hash);
      if (replay) {
        if (!completed) throw new ConflictException("Invalid booking state");
        return {booking,response:replay,replay:true};
      }


      const assertFree=async(start:Date,end:Date)=>{
        if(!booking.salesperson.active || !check || await this.occupied(tx,tenant.id,booking.salesperson_id,start,end,id) ||
          check(booking.tenant,booking.salesperson,start,end))
          throw new ConflictException({code:"SLOT_UNAVAILABLE",message:"Slot already taken"});
      };
      const response: ActionReceipt = {status:"confirmed",booking_id:id,start_at_utc:toIsoUtc(booking.start_at_utc)};
      if (purpose === "verify") {
        if (!pending) throw new ConflictException("Verification unavailable");
        await assertFree(booking.start_at_utc,booking.end_at_utc);
        const changed = await tx.booking.updateMany({where:{id,tenant_id:tenant.id,status:"pending_verify",
          verify_token_jti:claims.jti,hold:{is:{expires_at_utc:{gt:utcNow()}}}},
          data:{status:"confirmed",verify_token_jti:null,email_verified_at:now}});
        if (changed.count !== 1) throw new ConflictException("Hold expired");
        await tx.hold.delete({where:{booking_id:id}});
      } else {
        if (booking.status !== "confirmed") throw new ConflictException("Invalid booking state");
        if (DateTime.fromJSDate(booking.start_at_utc).minus({hours:CANCEL_DEADLINE_HOURS}).toMillis() < now.getTime())
          throw new ConflictException("Booking deadline passed");
        if (purpose === "cancel") {
          await tx.booking.update({where:{id},data:{status:"canceled"}});
          await tx.hold.deleteMany({where:{booking_id:id}});
          response.status = "canceled";
        } else {
          if (!move) throw new BadRequestException("Missing slot");
          if (booking.start_at_utc.getTime() !== move.start.getTime() || booking.end_at_utc.getTime() !== move.end.getTime()) {
            if (!initial || +initial.start_at_utc!==+booking.start_at_utc || +initial.end_at_utc!==+booking.end_at_utc)
              throw new ConflictException({code:"SLOT_UNAVAILABLE",message:"Booking changed"});
            await assertFree(move.start,move.end);
            await tx.booking.update({where:{id},data:{start_at_utc:move.start,end_at_utc:move.end}});
            await tx.trackingEvent.create({data:{tenant_id:tenant.id,booking_id:id,type:"booking.rescheduled",occurred_at_utc:now,
              meta_json:{old_start_at_utc:response.start_at_utc,old_end_at_utc:toIsoUtc(booking.end_at_utc),
                new_start_at_utc:toIsoUtc(move.start),new_end_at_utc:toIsoUtc(move.end),by:"public_token"}}});
          }
          Object.assign(response,{status:"rescheduled",old_start_at_utc:response.start_at_utc,
            old_end_at_utc:toIsoUtc(booking.end_at_utc),new_start_at_utc:toIsoUtc(move.start),new_end_at_utc:toIsoUtc(move.end)});
        }
      }
      await tx.idempotencyKey.create({data:{tenant_id:tenant.id,scope,key,booking_id:id,request_hash:hash,response}});
      return {booking,response,replay:false};
    });
  }

  async confirmBooking(tenantSlug: string, token: string, key: string, _requestId?: string) {
    const {response,replay} = await this.applyAuthorizedAction(tenantSlug,"verify",token,key);
    if (!replay) {
      try { await this.runPostConfirmBestEffort(tenantSlug,response.booking_id); }
      catch { log("warn","confirm_post_process_failed"); }
    }
    return {id:response.booking_id,status:response.status,start_at_utc:new Date(response.start_at_utc)};
  }

  async cancelBooking(tenantSlug: string, id: string, token: string, key: string, _requestId?: string) {
    const {booking,replay} = await this.applyAuthorizedAction(tenantSlug,"cancel",token,key,id);
    if (!replay) {
      if (booking.graph_event) {
        try {
          const tenant = await prisma.tenant.findUniqueOrThrow({where:{id:booking.tenant_id}});
          await this.graph.deleteEvent(tenant.m365_tenant_id ?? "",booking.graph_event.organizer_user_id,booking.graph_event.event_id);
        } catch { log("warn","cancel_graph_delete_failed"); }
      }
      if (booking.meeting) {
        try { await this.zoom.deleteMeeting(booking.meeting.provider_meeting_id); }
        catch { log("warn","cancel_zoom_delete_failed"); }
      }
    }
    return {status:"canceled"};
  }

  async rescheduleBooking(tenantSlug: string, id: string, token: string,
    payload:{new_start_at:string;new_end_at:string},key:string,_requestId?:string) {
    const start = parseIsoToUtc(payload.new_start_at), end = parseIsoToUtc(payload.new_end_at);
    if (end <= start) throw new BadRequestException("invalid slot range");
    const {booking,response,replay} = await this.applyAuthorizedAction(tenantSlug,"reschedule",token,key,id,{start,end});
    if (!replay) {
      const tenant = await prisma.tenant.findUniqueOrThrow({where:{id:booking.tenant_id}});
      const moved = +booking.start_at_utc !== +start || +booking.end_at_utc !== +end;
      if ((moved || booking.customer_reinvite_required) && this.canPatchGraphEvent(tenant,booking)) {
        await this.patchGraphEventTimesBestEffort({tenantId:tenant.id,m365TenantId:tenant.m365_tenant_id ?? "",bookingId:id,
          organizerUserId:booking.graph_event!.organizer_user_id,eventId:booking.graph_event!.event_id,startUtc:start,endUtc:end,action:"reschedule_patch"});
      }
    }
    const {start_at_utc: _original,...result}=response;
    return result;
  }

  async reinviteBookingInternal(tenantSlug: string, bookingId: string) {
    const tenant = await prisma.tenant.findUnique({
      where: { slug: tenantSlug },
      select: { id: true, m365_tenant_id: true }
    });
    if (!tenant) throw new NotFoundException("Tenant not found");

    const booking = await prisma.booking.findFirst({
      where: { id: bookingId, tenant_id: tenant.id },
      include: { graph_event: true }
    });
    if (!booking) throw new NotFoundException("Booking not found");
    if (process.env.GRAPH_ENABLED === "0") {
      throw new BadRequestException("Graph is disabled");
    }
    if (!tenant.m365_tenant_id) {
      throw new BadRequestException("Tenant Microsoft Graph is not configured");
    }
    if (!booking.graph_event?.organizer_user_id || !booking.graph_event?.event_id) {
      throw new BadRequestException("Graph event is not available");
    }

    const bodyText = "=== BookingMVP Sync ===\nThis event was re-synced from booking system.\n";

    try {
      const patched = await this.graph.updateEventBody(
        tenant.m365_tenant_id,
        booking.graph_event.organizer_user_id,
        booking.graph_event.event_id,
        { bodyText }
      );
      await prisma.$transaction(async (tx) => {
        await tx.graphEvent.update({
          where: { booking_id: booking.id },
          data: {
            etag: patched.etag,
            updated_at: utcNow()
          }
        });
        await tx.booking.update({
          where: { id: booking.id },
          data: { customer_reinvite_required: false }
        });
        await tx.trackingEvent.create({
          data: {
            tenant_id: tenant.id,
            booking_id: booking.id,
            type: "booking.reinvited",
            occurred_at_utc: utcNow(),
            meta_json: {
              by: "internal_api",
              booking_id: booking.id,
              organizer_user_id: booking.graph_event!.organizer_user_id,
              event_id: booking.graph_event!.event_id
            }
          }
        });
      });
      return { ok: true };
    } catch (e) {
      const err = e instanceof Error ? e.message : String(e);
      log("warn", "graph_patch_failed", {
        action: "reinvite_body",
        bookingId: booking.id,
        organizerUserId: booking.graph_event.organizer_user_id,
        eventId: booking.graph_event.event_id,
        err
      });
      await prisma.$transaction(async (tx) => {
        await tx.booking.update({
          where: { id: booking.id },
          data: { customer_reinvite_required: true }
        });
        await tx.trackingEvent.create({
          data: {
            tenant_id: tenant.id,
            booking_id: booking.id,
            type: "graph.patch_failed",
            occurred_at_utc: utcNow(),
            meta_json: {
              action: "reinvite_body",
              booking_id: booking.id,
              organizer_user_id: booking.graph_event!.organizer_user_id,
              event_id: booking.graph_event!.event_id,
              error: err
            }
          }
        });
      });
      throw new BadRequestException(`Graph body patch failed: ${err}`);
    }
  }

  async recordAttendance(bookingId: string, tenantId: string, status: "attended" | "no_show") {
    const booking = await prisma.booking.findFirst({ where: { id: bookingId, tenant_id: tenantId } });
    if (!booking) throw new NotFoundException("Booking not found");

    await prisma.trackingEvent.create({
      data: {
        tenant_id: tenantId,
        booking_id: bookingId,
        type: status,
        occurred_at_utc: utcNow()
      }
    });

    return { status: "ok" };
  }

  async listBookingsInternal(
    tenantSlug: string,
    params: ListBookingsInternalParams = {}
  ): Promise<InternalBookingListItem[]> {
    const tenant = await prisma.tenant.findUnique({
      where: { slug: tenantSlug },
      select: { id: true }
    });
    if (!tenant) throw new NotFoundException("Tenant not found");

    const fromUtc = this.parseInternalDateParam(params.from, "from");
    const toUtc = this.parseInternalDateParam(params.to, "to");
    if (fromUtc && toUtc && fromUtc > toUtc) {
      throw new BadRequestException("from must be less than or equal to to");
    }
    const take = this.parseInternalLimit(params.limit);

    const startAtUtcFilter: Prisma.DateTimeFilter = {};
    if (fromUtc) startAtUtcFilter.gte = fromUtc;
    if (toUtc) startAtUtcFilter.lte = toUtc;

    const rows: any[] = await prisma.booking.findMany({
      where: {
        tenant_id: tenant.id,
        ...(fromUtc || toUtc ? { start_at_utc: startAtUtcFilter } : {})
      },
      orderBy: { start_at_utc: "asc" },
      take,
      select: {
        id: true,
        status: true,
        start_at_utc: true,
        end_at_utc: true,
        booking_mode: true,
        public_notes: true,
        customer: {
          select: {
            email: true,
            name: true,
            company: true
          }
        },
        salesperson: {
          select: {
            display_name: true,
            timezone: true
          }
        },
        meeting: {
          select: {
            provider: true,
            join_url: true
          }
        }
      }
    } as any);

    const baseItems: InternalBookingListItem[] = rows.map((row) => ({
      id: row.id,
      status: row.status,
      start_at_utc: toIsoUtc(row.start_at_utc),
      end_at_utc: toIsoUtc(row.end_at_utc),
      booking_mode: row.booking_mode,
      public_notes: row.public_notes,
      customer: {
        email: row.customer.email,
        name: row.customer.name,
        company: row.customer.company
      },
      salesperson: {
        display_name: row.salesperson.display_name,
        timezone: row.salesperson.timezone
      },
      meeting: row.meeting
        ? {
            provider: row.meeting.provider,
            ...(row.meeting.join_url ? { join_url: row.meeting.join_url } : {})
          }
        : null
    }));

    if (!params.includeEvents) {
      return baseItems;
    }

    const bookingIds = baseItems.map((item) => item.id);
    if (bookingIds.length === 0) {
      return baseItems.map((item) => ({ ...item, events: [] }));
    }

    const events: any[] = await prisma.trackingEvent.findMany({
      where: {
        tenant_id: tenant.id,
        booking_id: { in: bookingIds }
      },
      orderBy: { occurred_at_utc: "asc" },
      select: {
        booking_id: true,
        type: true,
        occurred_at_utc: true,
        meta_json: true
      }
    } as any);

    const eventsByBooking = new Map<string, InternalBookingEvent[]>();
    for (const event of events) {
      const list = eventsByBooking.get(event.booking_id) || [];
      list.push({
        type: event.type,
        occurred_at_utc: toIsoUtc(event.occurred_at_utc),
        meta_json: event.meta_json
      });
      eventsByBooking.set(event.booking_id, list);
    }

    return baseItems.map((item) => ({
      ...item,
      events: eventsByBooking.get(item.id) || []
    }));
  }

  async resendConfirmationEmails(tenantSlug: string, limit: number) {
    const tenant = await prisma.tenant.findUnique({
      where: { slug: tenantSlug },
      select: { id: true, m365_tenant_id: true, public_location_text: true }
    });
    if (!tenant) throw new NotFoundException("Tenant not found");

    const take = Math.max(1, Math.min(500, Math.floor(limit || 50)));
    const bookings = await prisma.booking.findMany({
      where: {
        tenant_id: tenant.id,
        status: BookingStatus.confirmed,
        customer_notify_required: true
      },
      orderBy: { start_at_utc: "asc" },
      take,
      include: {
        customer: true,
        salesperson: true,
        meeting: true
      }
    });

    let processed = 0;
    for (const booking of bookings) {
      if (!booking.customer || !booking.salesperson) continue;
      await this.sendConfirmationEmailBestEffort({
        tenantSlug,
        tenant,
        booking,
        zoomJoinUrl: booking.meeting?.join_url ?? null
      });
      processed += 1;
    }

    return { processed };
  }

  async expireHolds() {
    const now = utcNow();
    await prisma.idempotencyKey.deleteMany({where:{request_hash:{not:null},created_at:{lte:new Date(now.getTime()-86400000)}}});
    const expired = await prisma.booking.findMany({
      where: {
        status: { in: [BookingStatus.hold, BookingStatus.pending_verify] },
        hold: { is: { expires_at_utc: { lte: now } } }
      },
      select: { id: true,tenant_id:true }
    });
    let count=0;
    for(const row of expired) count+=await slotTransaction(row.tenant_id,tx=>this.release(tx,row.id));
    return {expiredBookings:count,deletedHolds:count};
  }

  issueToken(bookingId: string, tenantId: string, purpose: TokenPurpose, expSeconds: number, jti: string) {
    return signBookingToken({
      exp: expSeconds,
      jti,
      booking_id: bookingId,
      tenant_id: tenantId,
      generation: bookingId,
      purpose
    });
  }
}
