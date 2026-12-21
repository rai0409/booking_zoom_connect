import { createHash } from "node:crypto";
import { securityEvent } from "./logger";
import jwt from "jsonwebtoken";
import { config } from "../config";

export type TokenPurpose = "verify" | "cancel" | "reschedule";

export type BookingTokenPayload = {
  iss: string;
  aud: string;
  exp: number;
  jti: string;
  tenant_id: string;
  booking_id: string;
  generation?: string;
  purpose: TokenPurpose;
};

function keyId(secret: string) {
  return createHash("sha256").update(secret).digest("hex").slice(0, 24);
}

type Ring = Pick<typeof config.security, "secret" | "previous" | "until">;

export function signBookingToken(
  payload: Omit<BookingTokenPayload, "iss" | "aud">,
  ring: Ring = config.security,
): string {
  return jwt.sign({ ...payload, iss: config.baseUrl, aud: "booking-system" }, ring.secret, {
    algorithm: "HS256",
    keyid: keyId(ring.secret),
    noTimestamp: true,
  });
}

export function verifyBookingToken(token: string, ring: Ring = config.security): BookingTokenPayload {
  try {
    const header = jwt.decode(token, { complete: true })?.header;
    if (!header || header.alg !== "HS256") throw new jwt.JsonWebTokenError("Invalid token");
    const keys = [ring.secret];
    if (ring.previous && Date.now() < ring.until) keys.push(ring.previous);
    for (const secret of keys) {
      if (header.kid !== undefined && header.kid !== keyId(secret)) continue;
      try {
        const claims = jwt.verify(token, secret, {
          algorithms: ["HS256"],
          issuer: config.baseUrl,
          audience: "booking-system",
        });
        if (
          typeof claims !== "object" ||
          !Number.isSafeInteger(claims.exp) ||
          !["verify", "cancel", "reschedule"].includes(claims.purpose) ||
          ![claims.jti, claims.booking_id, claims.tenant_id].every((v) => typeof v === "string" && v.length)
        ) {
          throw new jwt.JsonWebTokenError("Invalid claims");
        }
        return claims as BookingTokenPayload;
      } catch (error) {
        if (error instanceof jwt.TokenExpiredError || header.kid !== undefined) throw error;
      }
    }
    throw new jwt.JsonWebTokenError("Invalid token");
  } catch (error) {
    securityEvent("invalid_signature");
    throw error;
  }
}
