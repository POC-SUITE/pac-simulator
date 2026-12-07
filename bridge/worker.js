/* PAC Simulator data bridge (Cloudflare Worker).
   The browser can't read Yahoo Finance / OpenFIGI directly (they don't allow it: no CORS).
   This worker fetches them on the app's behalf. It only forwards to these two sites,
   only for the app's own pages, and keeps nothing: it never sees anyone's portfolio,
   only the ISIN or ticker being looked up.

   Calls:  GET  /yahoo/<path>?<query>   -> https://query2.finance.yahoo.com/<path>
           POST /openfigi                -> https://api.openfigi.com/v3/mapping            */
const ALLOWED_ORIGINS = ["https://poc-suite.github.io", "http://localhost:5080", "http://127.0.0.1:5080"];
const YAHOO_PATHS = [/^v8\/finance\/chart\/[^/]+$/, /^v1\/finance\/search$/];

function cors(origin) {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
}

export default {
  async fetch(req, env, ctx) {
    const origin = req.headers.get("Origin") || "";
    if (!ALLOWED_ORIGINS.includes(origin)) return new Response("Forbidden", { status: 403 });
    if (req.method === "OPTIONS") return new Response(null, { headers: cors(origin) });
    const url = new URL(req.url);
    let upstream, init = { headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)", "Accept": "application/json" } };
    if (req.method === "GET" && url.pathname.startsWith("/yahoo/")) {
      const path = url.pathname.slice(7);
      if (!YAHOO_PATHS.some(re => re.test(path))) return new Response("Not allowed", { status: 400, headers: cors(origin) });
      upstream = `https://query2.finance.yahoo.com/${path}${url.search}`;
    } else if (req.method === "POST" && url.pathname === "/openfigi") {
      const body = await req.text();
      if (body.length > 2000) return new Response("Too large", { status: 400, headers: cors(origin) });
      upstream = "https://api.openfigi.com/v3/mapping";
      init = { method: "POST", body, headers: { ...init.headers, "Content-Type": "application/json" } };
    } else return new Response("Not found", { status: 404, headers: cors(origin) });

    // the same price history is asked again and again: keep it 6 hours in Cloudflare's cache
    const cacheable = init.method !== "POST";
    const cache = caches.default, key = new Request(upstream);
    if (cacheable) { const hit = await cache.match(key); if (hit) return new Response(hit.body, { status: hit.status, headers: { ...Object.fromEntries(hit.headers), ...cors(origin) } }); }
    const r = await fetch(upstream, init);
    const text = await r.text();
    const out = new Response(text, { status: r.status, headers: { "Content-Type": "application/json", "Cache-Control": "max-age=21600" } });
    if (cacheable && r.ok) ctx.waitUntil(cache.put(key, out.clone()));
    return new Response(text, { status: r.status, headers: { "Content-Type": "application/json", ...cors(origin) } });
  },
};
