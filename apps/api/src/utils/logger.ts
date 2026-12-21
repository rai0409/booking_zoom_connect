export type LogLevel = "debug" | "info" | "warn" | "error";

const windows = new Map<string, { until: number; suppressed: number }>();

/**
 * Minimal structured logger.
 * Keep signature stable for service code and tests.
 */
export function log(level: LogLevel, event: string, meta: Record<string, unknown> = {}): void {
  if (process.env.NODE_ENV === "test") {
    if (level !== "warn" && level !== "error") return;
  }
  // Callers use fixed event names. Never key this map by request metadata.
  let suppressed = 0;
  if (process.env.NODE_ENV === "production") {
    const now = Date.now();
    const window = windows.get(event);
    if (window && now < window.until) {
      window.suppressed++;
      return;
    }
    suppressed = window?.suppressed ?? 0;
    windows.set(event, { until: now + 10000, suppressed: 0 });
  }
  const payload = {
    level,
    event,
    ...(suppressed ? { suppressed } : {}),
    ...(typeof meta.status === "number" ? { status: meta.status } : {}),
    ts: new Date().toISOString(),
  };
  const line = JSON.stringify(payload);
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}

type SecurityEvent = "invalid_signature" | "rate_limited" | "internal_error" | "invalid_request";
export function securityEvent(event: SecurityEvent) {
  log(event === "internal_error" ? "error" : "warn", event);
}
