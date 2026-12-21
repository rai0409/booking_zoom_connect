import { createHash } from "node:crypto";
import { isIP } from "node:net";

type Env = NodeJS.ProcessEnv;

export class ConfigurationError extends Error {
  constructor(name: string) {
    super(`Invalid setting: ${name}`);
  }
}

function invalid(name: string): never {
  throw new ConfigurationError(name);
}

function required(env: Env, name: string) {
  const value = env[name]?.trim();
  if (!value || /^(?:change[-_]?me|placeholder|example|sample|test|dev-secret)$/i.test(value)) invalid(name);
  return value;
}

function strongKey(env: Env, name: string) {
  const key = required(env, name);
  // Keep the original UTF-8 signing bytes for compatibility with legacy HS256 links.
  const hex = /^[a-f0-9]+$/i.test(key) && key.length % 2 === 0;
  const bytes = Buffer.from(key, hex ? "hex" : "base64url");
  const canonical =
    hex || bytes.toString("base64url") === key.replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
  if (
    !canonical ||
    bytes.length < 32 ||
    bytes.length > 256 ||
    new Set(bytes).size < 16 ||
    /(?:change[-_]?me|password|placeholder|example|sample|dev[-_]?secret)/i.test(key) ||
    /^(.{1,32})\1+$/i.test(key) ||
    env[name] !== key
  )
    invalid(name);
  return key;
}

function integer(env: Env, name: string, fallback: number, max: number, min = 1) {
  const raw = env[name] ?? String(fallback);
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n < min || n > max) invalid(name);
  return n;
}

export function readSecurity(env: Env, now = Date.now()) {
  const production = env.NODE_ENV === "production";
  if (!["production", "development", "test"].includes(env.NODE_ENV ?? "")) invalid("NODE_ENV");
  const secret = production ? strongKey(env, "JWT_SECRET") : env.JWT_SECRET || "dev-secret";
  const previous = env.JWT_PREVIOUS_SECRET;
  const until = Date.parse(env.JWT_PREVIOUS_UNTIL ?? "");
  if (previous !== undefined || env.JWT_PREVIOUS_UNTIL !== undefined) {
    strongKey(env, "JWT_PREVIOUS_SECRET");
    if (
      previous === secret ||
      !Number.isFinite(until) ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(env.JWT_PREVIOUS_UNTIL ?? "") ||
      until > now + 30 * 86400000
    )
      invalid("JWT_PREVIOUS_UNTIL / JWT_PREVIOUS_SECRET");
  }
  const revoked = env.JWT_REVOKED_SHA256?.split(",").map((v) => v.trim().toLowerCase()) ?? [];
  if (revoked.some((v) => !/^[a-f0-9]{64}$/.test(v))) invalid("JWT_REVOKED_SHA256");
  if (
    [secret, previous].some((key) => key && revoked.includes(createHash("sha256").update(key).digest("hex")))
  ) {
    invalid("JWT_SECRET / JWT_PREVIOUS_SECRET (revoked)");
  }
  const proxies = env.TRUSTED_PROXIES ? env.TRUSTED_PROXIES.split(",").map((s) => s.trim()) : [];
  for (const cidr of proxies) {
    const [addr, prefix, extra] = cidr.split("/");
    const family = isIP(addr);
    const ipv6Host = family === 6 ? new URL(`http://[${addr.split("%")[0]}]`).hostname : "";
    const specialIPv6 =
      ipv6Host.startsWith("[::") && !(ipv6Host === "[::1]" && (prefix === undefined || prefix === "128"));
    if (
      !family ||
      specialIPv6 ||
      addr === "0.0.0.0" ||
      addr.includes("%") ||
      extra !== undefined ||
      (prefix !== undefined &&
        (!/^\d+$/.test(prefix) ||
          Number(prefix) < (family === 4 ? 8 : 32) ||
          Number(prefix) > (family === 4 ? 32 : 128)))
    )
      invalid("TRUSTED_PROXIES");
  }
  if (production) {
    for (const name of ["DEBUG", "NODE_DEBUG"]) if (env[name]) invalid(name);
    if (env.CORS_ORIGINS) invalid("CORS_ORIGINS (cross-origin API access is disabled)");
    if (strongKey(env, "ADMIN_API_KEY") === secret || env.ADMIN_API_KEY === previous)
      invalid("ADMIN_API_KEY");
    for (const name of ["GRAPH_MOCK", "ZOOM_MOCK"]) {
      if ((env[name] ?? "false").toLowerCase() !== "false") invalid(name);
    }
    for (const name of [
      "BOOT_TRACE",
      "PUBLIC_RETURN_VERIFY_TOKEN",
      "GRAPH_BUSY_DEBUG",
      "EXPIRY_WORKER_TRACE",
    ]) {
      if ((env[name] ?? "0") !== "0") invalid(name);
    }
    if ((env.RATE_LIMIT_ENABLED ?? "1") !== "1") invalid("RATE_LIMIT_ENABLED");
    if (!["1", "0"].includes(env.GRAPH_ENABLED ?? "")) invalid("GRAPH_ENABLED");
    if (env.GRAPH_ENABLED === "1") {
      for (const name of ["MS_CLIENT_ID", "MS_CLIENT_SECRET", "MS_SHARED_MAILBOX"]) required(env, name);
      if (!/^[^@\s]+@[^@\s]+$/.test(env.MS_SHARED_MAILBOX!)) invalid("MS_SHARED_MAILBOX");
    }
    if ((env.MAIL_DRIVER ?? "graph") !== "graph") invalid("MAIL_DRIVER");
    if (env.QUEUE_DRIVER !== "servicebus") invalid("QUEUE_DRIVER");
    required(env, "SERVICEBUS_QUEUE_NAME");
    const connection = required(env, "SERVICEBUS_CONNECTION");
    if (
      !/^Endpoint=sb:\/\/[^/;\s]+\/?;/i.test(connection) ||
      !/;SharedAccessKeyName=[^;]+/i.test(connection) ||
      !/;SharedAccessKey=[^;\s]+/i.test(connection)
    )
      invalid("SERVICEBUS_CONNECTION");
    const busKey = connection.match(/;SharedAccessKey=([^;]+)/i)?.[1] ?? "";
    if (Buffer.from(busKey, "base64").length < 32 || new Set(Buffer.from(busKey, "base64")).size < 16)
      invalid("SERVICEBUS_CONNECTION");
    for (const name of ["BASE_URL", "API_BASE_URL", "DATABASE_URL"]) {
      let url: URL;
      try {
        url = new URL(required(env, name));
      } catch {
        invalid(name);
      }
      if (
        name === "DATABASE_URL" &&
        url.password &&
        /^(booking|postgres|password|change-me)$/i.test(url.password)
      )
        invalid(name);
      if (
        !url.hostname ||
        (name === "DATABASE_URL"
          ? !["postgres:", "postgresql:"].includes(url.protocol) || url.pathname.length < 2
          : url.protocol !== "https:" ||
            url.username ||
            url.password ||
            url.search ||
            url.hash ||
            url.pathname !== "/")
      )
        invalid(name);
    }
    for (const alias of ["PUBLIC_BASE_URL", "APP_BASE_URL"]) {
      if (env[alias] && env[alias]?.replace(/\/$/, "") !== env.BASE_URL?.replace(/\/$/, "")) invalid(alias);
    }
  }
  return {
    production,
    secret,
    previous,
    until,
    proxies,
    holdTtlMinutes: integer(env, "HOLD_TTL_MINUTES", production ? 20 : 30, 1440),
    port: integer(env, "PORT", 4000, 65535),
    limits: {
      enabled: env.RATE_LIMIT_ENABLED !== "0",
      windowMs: integer(env, "RATE_LIMIT_WINDOW_MS", 60000, 3600000),
      capacity: integer(env, "RATE_LIMIT_MAX_KEYS", 10000, 100000, 2),
      read: integer(env, "RATE_LIMIT_READ_MAX", 240, 10000),
      holds: integer(env, "RATE_LIMIT_HOLDS_MAX", 30, 10000),
      verify: integer(env, "RATE_LIMIT_VERIFY_MAX", 20, 10000),
      confirm: integer(env, "RATE_LIMIT_CONFIRM_MAX", 30, 10000),
      change: integer(env, "RATE_LIMIT_CHANGE_MAX", 30, 10000),
      resource: integer(env, "RATE_LIMIT_RESOURCE_MAX", 8, 1000),
    },
  };
}
