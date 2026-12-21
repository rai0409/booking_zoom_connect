// Mode A only. No HTTP listener, outbound requests, env access, files or customer data.
// Strict rotation and revocation are fault models, not claims about Zoom behavior.
import { randomBytes, createHash } from "node:crypto";
const fresh = () => randomBytes(32).toString("base64url");
const invalid = () => ({ status: 400, error: "invalid_grant" });
export const redirect = "https://service.invalid/manage/zoom/callback";
export const challenge = value => createHash("sha256").update(value).digest("base64url");

export function fixture(clock = Date.now) {
  const codes = new Map(), access = new Map(), refresh = new Map();
  const hosts = ["A1", "A2", "B1", "B2"];
  const counts = { issued: 0, refreshed: 0, revoked: 0, identified: 0 };
  function issue(host, scope) {
    const pair = { access_token: fresh(), refresh_token: fresh(), token_type: "bearer", expires_in: 3600, scope };
    const entry = { host, scope, at: clock(), pair };
    access.set(pair.access_token, entry);
    refresh.set(pair.refresh_token, entry);
    counts.issued++;
    return { status: 200, ...pair };
  }
  return {
    counts: () => ({ ...counts }),
    consent(host, state, { proof, scope = "user:read:user" } = {}) {
      if (!hosts.includes(host) || !state) return invalid();
      const code = fresh();
      codes.set(code, { host, proof, scope });
      return { state, code };
    },
    exchange({ code, uri, verifier }) {
      const c = codes.get(code);
      codes.delete(code);
      if (!c || uri !== redirect || (c.proof && (!verifier || challenge(verifier) !== c.proof))) return invalid();
      return issue(c.host, c.scope);
    },
    me(value) {
      const row = access.get(value);
      if (!row || clock() >= row.at + 3600000) return { status: 401 };
      if (!row.scope.split(" ").includes("user:read:user")) return { status: 403 };
      counts.identified++;
      return { status: 200, account_id: row.host[0], id: row.host };
    },
    async rotate(value, { fault, afterIssue } = {}) {
      const row = refresh.get(value);
      if (!row || clock() >= row.at + 90 * 86400000) return invalid();
      if (fault === "limited") return { status: 429, retryAfter: 2 };
      if (fault === "unavailable") return { status: 503 };
      refresh.delete(value);
      counts.refreshed++;
      const next = issue(row.host, row.scope);
      await afterIssue?.();
      if (fault === "lost") throw new Error("mock_response_lost");
      return next;
    },
    revoke(value, fail = false) {
      if (fail) return { status: 503 };
      const row = access.get(value);
      if (!row) return invalid();
      // Deliberately simulate a wider blast radius than a single token.
      for (const [key, item] of access) if (item.host === row.host) {
        access.delete(key);
        refresh.delete(item.pair.refresh_token);
      }
      counts.revoked++;
      return { status: 200 };
    }
  };
}
