import { serverOrigin } from "./app/server-origin";

export function register() {
  if (
    process.env.NEXT_RUNTIME === "nodejs" &&
    process.env.NODE_ENV === "production" &&
    process.env.NEXT_PHASE !== "phase-production-build"
  ) {
    serverOrigin("APP_URL");
    serverOrigin("API_BASE_URL");
  }
}
