import { serverOrigin, responseHeaders } from "../../../../server-origin";
import { NextResponse } from "next/server";
import { randomUUID } from "crypto";

type RouteContext = { params: Promise<{ tenantSlug: string }> };

export async function POST(req: Request, context: RouteContext) {
  const params = await context.params;
  const base = serverOrigin("API_BASE_URL");
  const idem = req.headers.get("idempotency-key") ?? req.headers.get("Idempotency-Key") ?? randomUUID();
  const payload = await req.json().catch(() => ({}));

  const r = await fetch(`${base}/v1/public/${params.tenantSlug}/auth/verify-email`, {
    method: "POST",
    cache: "no-store",
    headers: {
      "Content-Type": "application/json",
      "Idempotency-Key": idem,
    },
    body: JSON.stringify(payload),
  });

  const body = await r.text();
  return new NextResponse(body, {
    status: r.status,
    headers: responseHeaders(r),
  });
}
