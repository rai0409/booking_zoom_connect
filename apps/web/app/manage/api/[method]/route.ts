import { serverOrigin } from "../../../server-origin";
export const dynamic = "force-dynamic";
async function proxy(
	req: Request,
	{ params }: { params: Promise<{ method: string }> },
) {
	const { method } = await params;
	const get = req.method === "GET";
	if (
		!(get ? ["callback", "me", "zoom-return"] : ["login", "logout", "command", "zoom"]).includes(
			method,
		)
	)
		return new Response(null, { status: 404 });
	const headers = new Headers();
	if (!get) {
		if (
			req.headers.get("origin") !== serverOrigin("APP_URL") ||
			req.headers.get("x-manage") !== "1" ||
			req.headers.get("content-type") !== "application/json"
		)
			return new Response(null, { status: 403 });
		headers.set("origin", serverOrigin("APP_URL"));
		headers.set("x-manage", "1");
		headers.set("content-type", "application/json");
	}
	headers.set(
		"cookie",
		(req.headers.get("cookie") || "")
			.split(";")
			.filter((s) => /^(?:__Host-)?booking-(login|session)=/.test(s.trim()))
			.join(";"),
	);
	const url = new URL(req.url);
	if (method !== "callback" && method !== "zoom-return" && url.search)
		return new Response(null, { status: 400 });
	try {
		const r = await fetch(
			serverOrigin("API_BASE_URL") + "/v1/customer/" + method + url.search,
			{
				method: req.method,
				headers,
				body: get ? undefined : await req.text(),
				redirect: "manual",
				cache: "no-store",
			},
		);
		const out = new Headers({
			"Cache-Control": "private, no-store",
			"Referrer-Policy": "no-referrer",
			"Content-Type": "application/json",
		});
		for (const c of r.headers.getSetCookie()) out.append("Set-Cookie", c);
		const location = r.headers.get("location");
		if (location && ["/manage", "/manage?error=login", "/manage?error=zoom"].includes(location))
			out.set("Location", location);
		return new Response(r.ok ? await r.text() : null, {
			status: r.status,
			headers: out,
		});
	} catch {
		return new Response(null, { status: 503 });
	}
}
export { proxy as GET, proxy as POST };
export function HEAD() {
	return new Response(null, { status: 405 });
}
