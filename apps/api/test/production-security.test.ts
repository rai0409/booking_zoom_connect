import { createHash, randomBytes } from "node:crypto";
import jwt from "jsonwebtoken";
import { ExpressAdapter } from "@nestjs/platform-express";
import { readSecurity } from "../src/security-config";
import { config } from "../src/config";
import { signBookingToken, verifyBookingToken } from "../src/utils/jwt";
import { createPublicRateLimiter } from "../src/middleware/public-rate-limit";
import { ReadyController } from "../src/ready.controller";
import { HealthController } from "../src/health.controller";
import { log } from "../src/utils/logger";

const key = () => randomBytes(32).toString("base64");
function production(): NodeJS.ProcessEnv {
  return {
    NODE_ENV: "production",
    JWT_SECRET: key(),
    ADMIN_API_KEY: key(),
    GRAPH_ENABLED: "0",
    BASE_URL: "https://booking.example.invalid",
    API_BASE_URL: "https://api.example.invalid",
    DATABASE_URL: "postgresql://localhost/test",
    QUEUE_DRIVER: "servicebus",
    SERVICEBUS_QUEUE_NAME: "jobs",
    SERVICEBUS_CONNECTION: `Endpoint=sb://synthetic.invalid/;SharedAccessKeyName=test;SharedAccessKey=${key()}`,
  };
}

describe("startup policy", () => {
  test("accepts an explicit production profile without Zoom credentials", () => {
    expect(readSecurity(production()).production).toBe(true);
    expect(readSecurity({ NODE_ENV: "development" }).production).toBe(false);
  });
  test.each([
    ["NODE_ENV", "prod"],
    ["JWT_SECRET", ""],
    ["JWT_SECRET", "change-me"],
    ["JWT_SECRET", "a".repeat(64)],
    ["ADMIN_API_KEY", "dev-secret"],
    ["QUEUE_DRIVER", "memory"],
    ["QUEUE_DRIVER", "unknown"],
    ["DATABASE_URL", "invalid"],
    ["BASE_URL", "http://public.example.invalid"],
    ["API_BASE_URL", "bad"],
    ["GRAPH_ENABLED", ""],
    ["GRAPH_ENABLED", "1"],
    ["GRAPH_MOCK", "true"],
    ["ZOOM_MOCK", "true"],
    ["PUBLIC_RETURN_VERIFY_TOKEN", "1"],
    ["BOOT_TRACE", "1"],
    ["RATE_LIMIT_ENABLED", "0"],
    ["RATE_LIMIT_WINDOW_MS", "0"],
    ["RATE_LIMIT_MAX_KEYS", "Infinity"],
    ["TRUSTED_PROXIES", "0.0.0.0/0"],
    ["TRUSTED_PROXIES", "::ffff:0:0/96"],
    ["TRUSTED_PROXIES", "::/0"],
    ["TRUSTED_PROXIES", "true"],
    ["CORS_ORIGINS", "*"],
  ])("rejects invalid %s", (name, value) => {
    expect(() => readSecurity({ ...production(), [name]: value })).toThrow();
  });
  test("errors omit supplied values", () => {
    const sensitive = "invalid-" + key();
    try {
      readSecurity({ ...production(), DATABASE_URL: sensitive });
    } catch (e) {
      expect((e as Error).message).toEqual("Invalid setting: DATABASE_URL");
      return;
    }
    throw new Error("invalid setting accepted");
  });
  test("revocation applies to both slots and old-key configuration needs a deadline", () => {
    const e = production(),
      old = key(),
      until = new Date(Date.now() + 60000).toISOString();
    expect(() => readSecurity({ ...e, JWT_PREVIOUS_SECRET: old })).toThrow();
    expect(() =>
      readSecurity({ ...e, JWT_PREVIOUS_SECRET: "dev-secret", JWT_PREVIOUS_UNTIL: until }),
    ).toThrow();
    for (const k of [old, e.JWT_SECRET!]) {
      expect(() =>
        readSecurity({
          ...e,
          JWT_PREVIOUS_SECRET: old,
          JWT_PREVIOUS_UNTIL: until,
          JWT_REVOKED_SHA256: createHash("sha256").update(k).digest("hex"),
        }),
      ).toThrow("revoked");
    }
  });
});

describe("booking signing keys", () => {
  const active = key(),
    old = key();
  const ring = { secret: active, previous: old, until: Date.now() + 60000 };
  const claims = {
    booking_id: "b",
    tenant_id: "t",
    exp: Math.floor(Date.now() / 1000) + 300,
    jti: "j",
    purpose: "verify" as const,
  };
  const legacy = (secret: string, exp = claims.exp) =>
    jwt.sign({ ...claims, exp, iss: config.baseUrl, aud: "booking-system" }, secret, {
      algorithm: "HS256",
      noTimestamp: true,
    });
  test("new signatures use only the active key; both generations of legacy headers remain readable", () => {
    const token = signBookingToken(claims, ring);
    expect(jwt.decode(token, { complete: true })?.header.kid).toBeTruthy();
    for (const item of [
      token,
      legacy(active),
      legacy(old),
      signBookingToken(claims, { ...ring, secret: old }),
    ])
      expect(verifyBookingToken(item, ring).booking_id).toBe("b");
    expect(() => jwt.verify(token, old)).toThrow();
  });
  test("expired/removed key, expired claim, tamper, unknown kid and another HMAC algorithm fail", () => {
    expect(() => verifyBookingToken(legacy(old), { ...ring, until: Date.now() - 1 })).toThrow();
    expect(() => verifyBookingToken(legacy(old), { ...ring, previous: undefined })).toThrow();
    const payload = { ...claims, iss: config.baseUrl, aud: "booking-system" };
    for (const token of [
      legacy(active, 1),
      legacy(active) + "x",
      jwt.sign(payload, active, { keyid: "unknown" }),
      jwt.sign(payload, active, { algorithm: "HS384" }),
    ])
      expect(() => verifyBookingToken(token, ring)).toThrow();
  });
});

describe("public request budgets", () => {
  const limits = {
    ...readSecurity({ NODE_ENV: "test" }).limits,
    read: 2,
    holds: 2,
    verify: 2,
    confirm: 2,
    change: 2,
    resource: 2,
    windowMs: 1000,
  };
  function fixture() {
    let now = 100;
    const limit = createPublicRateLimiter(limits, () => now);
    function hit(path: string, ip = "192.0.2.1", body = {}, method = "POST") {
      const req = { path, ip, body, method };
      const res = {
        setHeader: jest.fn().mockReturnThis(),
        status: jest.fn().mockReturnThis(),
        json: jest.fn(),
      };
      const next = jest.fn();
      limit(req as never, res as never, next);
      return { res, next };
    }
    return { hit, advance: () => (now += 1000) };
  }
  test.each([
    "availability",
    "salespersons",
    "holds",
    "auth/verify-email",
    "auth/recover",
    "confirm",
    "confirm-by-id",
    "bookings/b/cancel",
    "bookings/b/reschedule",
  ])("limits %s, returns Retry-After, expires", (route) => {
    const { hit, advance } = fixture(),
      path = "/v1/public/acme/" + route;
    const send = () =>
      hit(path, undefined, {}, ["availability", "salespersons"].includes(route) ? "GET" : "POST");
    expect(send().next).toHaveBeenCalled();
    expect(send().next).toHaveBeenCalled();
    const limited = send();
    expect(limited.res.status).toHaveBeenCalledWith(429);
    expect(limited.res.setHeader).toHaveBeenCalledWith("Retry-After", "1");
    advance();
    expect(send().next).toHaveBeenCalled();
  });
  test("resource budgets span clients; unrelated clients and Graph notifications remain independent", () => {
    const { hit } = fixture(),
      path = "/v1/public/acme/auth/verify-email";
    for (const ip of ["192.0.2.1", "192.0.2.2"])
      expect(hit(path, ip, { booking_id: "b" }).next).toHaveBeenCalled();
    expect(hit(path, "192.0.2.3", { booking_id: "b" }).res.status).toHaveBeenCalledWith(429);
    expect(hit(path, "192.0.2.3", { booking_id: "c" }).next).toHaveBeenCalled();
    for (let i = 0; i < 4; i++) expect(hit("/v1/webhooks/graph").next).toHaveBeenCalled();
  });
  test("full storage preserves existing budgets and reclaims expired slots", () => {
    let now = 0;
    const limit = createPublicRateLimiter({ ...limits, capacity: 2 }, () => now);
    function attempt(ip: string) {
      const next = jest.fn();
      const res = {
        setHeader: jest.fn().mockReturnThis(),
        status: jest.fn().mockReturnThis(),
        json: jest.fn(),
      };
      limit(
        {
          method: "POST",
          path: "/v1/public/acme/holds",
          ip,
          body: { customer: { email: "qa@example.invalid" } },
        } as never,
        res as never,
        next,
      );
      return !!next.mock.calls.length;
    }
    expect(attempt("192.0.2.1")).toBe(true);
    expect(attempt("192.0.2.2")).toBe(false);
    expect(attempt("192.0.2.1")).toBe(true);
    now += limits.windowMs;
    expect(attempt("192.0.2.2")).toBe(true);
  });
  test("Express selects the nearest untrusted hop, including IPv6", () => {
    const app = new ExpressAdapter().getInstance();
    app.set(
      "trust proxy",
      readSecurity({ NODE_ENV: "test", TRUSTED_PROXIES: "192.0.2.10,2001:db8:1::/64" }).proxies,
    );
    function client(peer: string, forwarded: string) {
      const req = Object.create(app.request);
      Object.defineProperty(req, "socket", { value: { remoteAddress: peer } });
      req.headers = { "x-forwarded-for": forwarded };
      return req.ip;
    }
    expect(client("198.51.100.7", "192.0.2.99")).toBe("198.51.100.7");
    expect(client("192.0.2.10", "198.51.100.7, 2001:db8:1::1")).toBe("198.51.100.7");
    expect(client("2001:db8:1::2", "2001:db8:2::3")).toBe("2001:db8:2::3");
  });
});

test("readiness only discloses a boolean on success, missing dependencies and exceptions", async () => {
  expect(new HealthController().getHealth()).toEqual({ status: "ok" });
  const check = jest
    .fn()
    .mockResolvedValueOnce({ ok: true, checks: { private: true } })
    .mockResolvedValueOnce({ ok: false })
    .mockRejectedValueOnce(new Error("private"));
  const ready = new ReadyController({ check });
  expect(await ready.getReady()).toEqual({ ok: true });
  for (let i = 0; i < 2; i++)
    await expect(ready.getReady()).rejects.toMatchObject({ status: 503, response: { ok: false } });
});
test("structured errors omit untrusted metadata", () => {
  const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
  try {
    log("warn", "verify_failed", {
      message: "private",
      token: "private",
      email: "private",
      requestId: "private",
    });
    expect(warn.mock.calls[0][0]).not.toContain("private");
  } finally {
    warn.mockRestore();
  }
});
