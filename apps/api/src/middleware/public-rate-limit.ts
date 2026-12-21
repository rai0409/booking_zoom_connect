import { createHmac, randomBytes } from "node:crypto";
import { isIP } from "node:net";
import type { Request, Response, NextFunction } from "express";
import type { readSecurity } from "../security-config";
import { securityEvent } from "../utils/logger";

type Limits = ReturnType<typeof readSecurity>["limits"];
type Bucket = { count: number; end: number };

// Fixed windows expire in insertion order. Memory and cleanup cost are bounded by capacity.
export function createPublicRateLimiter(limits: Limits, clock = Date.now) {
  const buckets = new Map<string, Bucket>();
  const salt = randomBytes(32);
  const key = (...parts: string[]) => createHmac("sha256", salt).update(JSON.stringify(parts)).digest("hex");
  return (req: Request, res: Response, next: NextFunction) => {
    const [, namespace, visibility, tenant, ...tail] = req.path.toLowerCase().split("/");
    if (!limits.enabled || namespace !== "v1" || (visibility !== "public" && visibility !== "customer")) return next();
    const route = tail.filter(Boolean).join("/");
    let kind: "read" | "holds" | "verify" | "confirm" | "change" = "read";
    let target: unknown;
    if (req.method === "POST") {
      if (visibility === "customer") {
        // A reverse proxy can share an address across many customer sessions.
        // Keep a hard IP ceiling and separate login, reads and session mutations.
        if (tenant === "login") kind = "verify";
        else if (tenant === "command" && !["dashboard", "booking", "staff"].includes(req.body?.op)) kind = "change";
      } else if (route === "holds") {
        kind = "holds";
        target = req.body?.customer?.email;
      } else if (route === "auth/recover") {
        kind = "verify";
        target = req.body?.token;
      } else if (route === "auth/verify-email") {
        kind = "verify";
        target = req.body?.booking_id;
      } else if (route === "confirm" || route === "confirm-by-id") {
        kind = "confirm";
        target = route === "confirm" ? req.body?.token : req.body?.booking_id;
      } else {
        kind = "change";
        try {
          target = decodeURIComponent(tail[1] ?? "");
        } catch {
          target = undefined;
        }
      }
    }
    const now = clock();
    for (const [id, bucket] of buckets) {
      if (bucket.end > now) break;
      buckets.delete(id);
    }
    const reported = req.ip;
    const client = reported && isIP(reported) ? reported : (req.socket.remoteAddress ?? "unknown");
    const address = isIP(client) === 6 ? new URL(`http://[${client.split("%")[0]}]`).hostname : client;
    const keys: [string, number][] = [];
    if (visibility === "customer" && kind === "change") {
      const session = req.headers.cookie?.match(/(?:^|;\s*)(?:__Host-)?booking-session=([a-f0-9]{64})(?:;|$)/)?.[1];
      keys.push([key("customer",address,"mutations"),limits.read]);
      keys.push([key("customer-session",session || address),limits.change]);
    } else {
      keys.push([key(visibility, address, kind), limits[kind]]);
    }
    if (typeof target === "string" && target.length) {
      let slug = tenant;
      try {
        slug = decodeURIComponent(tenant);
      } catch {
        /* Malformed slugs share the IP budget. */
      }
      keys.push([
        key("resource", slug, kind, kind === "confirm" ? target : target.trim().toLowerCase()),
        limits.resource,
      ]);
    }
    for (const [id, max] of keys) {
      const bucket = buckets.get(id);
      if (bucket && bucket.count >= max) return reject(res, bucket.end - now);
    }
    if (buckets.size + keys.filter(([id]) => !buckets.has(id)).length > limits.capacity) {
      const first = buckets.values().next().value as Bucket;
      return reject(res, first ? first.end - now : limits.windowMs);
    }
    for (const [id] of keys) {
      const bucket = buckets.get(id);
      if (bucket) bucket.count++;
      else buckets.set(id, { count: 1, end: now + limits.windowMs });
    }
    next();
  };
}

function reject(res: Response, wait: number) {
  securityEvent("rate_limited");
  return res
    .setHeader("Retry-After", String(Math.max(1, Math.ceil(wait / 1000))))
    .status(429)
    .json({ error: "rate limit" });
}
