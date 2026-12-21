import { NextResponse } from "next/server";
import { serverOrigin } from "../../../server-origin";
import { classifyPublicApiError } from "../errors";
import { linkReplayKey, parseSlotFromFormData } from "../helpers";
import {
  cancelBookingServer,
  confirmBookingServer,
  parseCancel,
  parseConfirm,
  parseReschedule,
  rescheduleBookingServer,
} from "../publicBookingApi";

export async function POST(req: Request, context: { params: Promise<{ tenantSlug: string }> }) {
  const { tenantSlug } = await context.params;
  const base = `${serverOrigin("APP_URL")}/public/${encodeURIComponent(tenantSlug)}`;
  const data = await req.formData().catch(() => null);
  const action = data?.get("action"),
    token = data?.get("token"),
    id = data?.get("booking_id");
  if (!data || typeof token !== "string" || !token || token.length > 2048)
    return new Response(null, { status: 400 });
  if (action === "recover") {
    const attempt = data.get("attempt");
    if (typeof attempt !== "string" || !/^recover:[0-9a-f-]{36}$/i.test(attempt))
      return new Response(null, { status: 400 });
    let accepted = false;
    try {
      const res = await fetch(
        `${serverOrigin("API_BASE_URL")}/v1/public/${encodeURIComponent(tenantSlug)}/auth/recover`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "Idempotency-Key": attempt },
          body: JSON.stringify({ token }),
          cache: "no-store",
        },
      );
      accepted = res.ok;
    } catch {
      accepted = false;
    }
    return NextResponse.redirect(`${base}/recovery?status=${accepted ? "accepted" : "retry"}`, 303);
  }
  if (action !== "confirm" && action !== "cancel" && action !== "reschedule")
    return new Response(null, { status: 400 });
  if (
    action !== "confirm" &&
    (typeof id !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id))
  )
    return new Response(null, { status: 400 });
  let error = "";
  try {
    if (action === "reschedule") {
      const slot = parseSlotFromFormData(data),
        attempt = data.get("attempt");
      if (!slot || typeof attempt !== "string" || !/^move:[0-9a-f-]{36}$/i.test(attempt)) error = "invalid_input";
      else {
        const key = linkReplayKey(action, JSON.stringify([attempt, token, slot]));
        const { res, text } = await rescheduleBookingServer(tenantSlug, String(id), token, slot, key);
        if (!res.ok) error = classifyPublicApiError(res.status, text, action).code;
        else if (parseReschedule(text).status !== "rescheduled") error = "request_failed";
      }
    } else {
      const key = linkReplayKey(action, token);
      const { res, text } =
        action === "confirm"
          ? await confirmBookingServer(tenantSlug, token, key)
          : await cancelBookingServer(tenantSlug, String(id), token, key);
      if (!res.ok) error = classifyPublicApiError(res.status, text, action).code;
      else if (
        action === "confirm" ? parseConfirm(text).status !== "confirmed" : parseCancel(text).status !== "canceled"
      )
        error = "request_failed";
    }
  } catch {
    error = "request_failed";
  }
  const result = new URL(`${base}/${action}`);
  if (action === "reschedule") {
    result.searchParams.set("status", error ? "reschedule_error" : "reschedule_success");
    if (error) result.searchParams.set("error", error);
  } else result.searchParams.set("status", error || "success");
  return NextResponse.redirect(result, 303);
}
