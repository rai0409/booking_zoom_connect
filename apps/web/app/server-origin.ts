export function serverOrigin(name: "API_BASE_URL" | "APP_URL") {
  const fallback =
    process.env.NODE_ENV !== "production" && name === "API_BASE_URL" ? "http://127.0.0.1:4000" : "";
  const value = process.env[name] || fallback;
  try {
    const url = new URL(value);
    const local = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
    if (
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== "/" ||
      !(
        url.protocol === "https:" ||
        (url.protocol === "http:" && (local || process.env.NODE_ENV !== "production"))
      )
    )
      throw new Error();
    return url.origin;
  } catch {
    throw new Error(`Invalid setting: ${name}`);
  }
}

export function responseHeaders(upstream: Response) {
  const headers = new Headers({ "Content-Type": upstream.headers.get("content-type") ?? "application/json" });
  const retry = upstream.headers.get("retry-after");
  if (upstream.status === 429 && retry && /^\d+$/.test(retry)) headers.set("Retry-After", retry);
  return headers;
}
