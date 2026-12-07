// Cloudflare Worker: thin, read-only proxy in front of GRID's GraphQL APIs.
// Keeps GRID_API_KEY server-side so it never ships to the browser.

const UPSTREAMS = {
  // Verified (GRID help center, and introspection through this proxy).
  "/series-state": "https://api-op.grid.gg/live-data-feed/series-state/graphql",
  // Central Data (verified via introspection through this proxy).
  "/central-data": "https://api-op.grid.gg/central-data/graphql",
};

const MAX_BODY_BYTES = 20_000;

// Cache lifetime in seconds, by query type.
function ttlFor(body, json) {
  if (/query\s+Titles\b/.test(body)) return 3600; // title list barely changes
  if (json.data?.seriesState?.finished) return 3600; // finished series never change
  if (/query\s+SeriesList\b/.test(body)) return 60; // schedule
  if (/query\s+SeriesDetail\b/.test(body)) return 30; // open match view
  return 60; // live series state (list cards)
}

function cors(env, request) {
  const allowed = env.ALLOWED_ORIGIN || "*";
  const origin = request.headers.get("Origin");
  const ok = allowed === "*" || origin === allowed;
  return {
    "Access-Control-Allow-Origin": ok ? (allowed === "*" ? "*" : origin) : "null",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Vary": "Origin",
  };
}

export default {
  async fetch(request, env, ctx) {
    const headers = cors(env, request);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
    if (request.method !== "POST") return new Response("POST only", { status: 405, headers });

    const upstream = UPSTREAMS[new URL(request.url).pathname];
    if (!upstream) return new Response("Not found", { status: 404, headers });

    const origin = request.headers.get("Origin");
    if (env.ALLOWED_ORIGIN && env.ALLOWED_ORIGIN !== "*" && origin !== env.ALLOWED_ORIGIN) {
      return new Response("Forbidden origin", { status: 403, headers });
    }

    const body = await request.text();
    if (body.length > MAX_BODY_BYTES) return new Response("Body too large", { status: 413, headers });
    if (/\bmutation\b|\bsubscription\b/i.test(body)) {
      return new Response("Only queries allowed", { status: 400, headers });
    }

    // Short edge cache keyed by path + body so many viewers share one upstream call.
    const cache = caches.default;
    const key = new Request(`${request.url}?b=${encodeURIComponent(body)}`, { method: "GET" });
    const hit = await cache.match(key);
    if (hit) {
      const r = new Response(hit.body, hit);
      Object.entries(headers).forEach(([k, v]) => r.headers.set(k, v));
      return r;
    }

    const res = await fetch(upstream, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": env.GRID_API_KEY },
      body,
    });
    // GRID rate-limits per key (20-40 requests/min by default), so cache by how often
    // the data can change. GraphQL errors arrive as HTTP 200, so never cache those.
    const text = await res.text();
    let ttl = 0;
    if (res.ok) {
      let json = null;
      try { json = JSON.parse(text); } catch { /* not JSON: don't cache */ }
      if (json && !json.errors) ttl = ttlFor(body, json);
    }
    const out = new Response(text, {
      status: res.status,
      headers: { "Content-Type": "application/json", "Cache-Control": ttl ? `public, max-age=${ttl}` : "no-store" },
    });
    if (ttl) ctx.waitUntil(cache.put(key, out.clone()));
    Object.entries(headers).forEach(([k, v]) => out.headers.set(k, v));
    return out;
  },
};
