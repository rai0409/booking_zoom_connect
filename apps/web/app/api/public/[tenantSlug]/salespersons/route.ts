import { serverOrigin, responseHeaders } from "../../../../server-origin";
import { NextResponse } from "next/server";

type RouteContext = { params: Promise<{ tenantSlug: string }> };

export async function GET(_: Request, context: RouteContext) {
  const params = await context.params;
  const base = serverOrigin("API_BASE_URL");
  const r = await fetch(`${base}/v1/public/${params.tenantSlug}/salespersons`, { cache: "no-store" });
  const body = await r.text();
  return new NextResponse(body, {
    status: r.status,
    headers: responseHeaders(r),
  });
}
