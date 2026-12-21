import { serverOrigin } from "./app/server-origin";
import { NextRequest, NextResponse } from "next/server";

export function middleware(request: NextRequest) {
  const pathname = request.nextUrl.pathname;
  let response = NextResponse.next();
  if (request.method === "POST") {
    const origin = request.headers.get("origin");
    const isApi = pathname.startsWith("/api/public/");
    const type = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    // API clients use JSON bearer capabilities; browser forms must carry our configured origin.
    if ((!isApi || origin !== null) && origin !== serverOrigin("APP_URL")) {
      response = new NextResponse(null, { status: 403 });
    } else if (
      isApi
        ? type !== "application/json"
        : type !== "application/x-www-form-urlencoded" && type !== "multipart/form-data"
    ) {
      response = new NextResponse(null, { status: 415 });
    }
  }
  response.headers.set("Cache-Control", "private, no-store");
  response.headers.set("Referrer-Policy", "strict-origin");
  return response;
}

export const config = { matcher: ["/public/:path*", "/api/public/:path*", "/:tenantSlug/book"] };
