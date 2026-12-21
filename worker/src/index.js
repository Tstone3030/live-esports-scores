// Cloudflare Worker: thin, read-only proxy in front of GRID's GraphQL APIs, the OpenDota live
// feed and Cito (CS2 / Valorant, plus its signed webhooks). Keeps GRID_API_KEY, RIOT_API_KEY, OPENDOTA_API_KEY, CITO_API_KEY and
// CITO_WEBHOOK_SECRET server-side so they never
// ship to the browser. Usage counters, the shared OpenDota/Cito copies and their daily caps live
// in the Stats Durable Object (src/stats.js); the admin dashboard reads them back.

import { Stats } from "./stats.js";
import DASHBOARD_HTML from "./dashboard.html";

export { Stats };

const UPSTREAMS = {
  // Verified (GRID help center, and introspection through this proxy).
  "/series-state": "https://api-op.grid.gg/live-data-feed/series-state/graphql",
  // Central Data (verified via introspection through this proxy).
  "/central-data": "https://api-op.grid.gg/central-data/graphql",
};

// Riot Open Access uses its own key. Same upstream hosts (per GRID's Riot page; not yet
// confirmed against a live Riot key), reached under a /riot prefix so the two products
// never share a key or a cache entry.
const RIOT_PREFIX = "/riot";

const MAX_BODY_BYTES = 20_000;

function cors(env, request) {
  const allowed = env.ALLOWED_ORIGIN || "*";
  const origin = request.headers.get("Origin");
  const ok = allowed === "*" || origin === allowed;
  return {
    "Access-Control-Allow-Origin": ok ? (allowed === "*" ? "*" : origin) : "null",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Expose-Headers": "X-Data-Note",
    "Vary": "Origin",
  };
}

const statsStub = (env) => env.STATS.get(env.STATS.idFromName("main"));

// Fire-and-forget usage counting. It must never slow down or break a proxied request, so every
// failure (including the free plan's daily Durable Object limit) is swallowed.
// Reads one signed Cito delivery: the parsed event, or the 401/413 answer to send back.
async function readCitoHook(request, env, ctx, secret, rejectedMetric) {
  const raw = await request.arrayBuffer();
  if (raw.byteLength > 200_000) return new Response("Body too large", { status: 413 });
  const sig = request.headers.get("X-Cito-Signature") ?? "";
  let ok = false;
  if (/^[0-9a-f]{64}$/.test(sig)) {
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
    const bytes = Uint8Array.from(sig.match(/../g).map((h) => parseInt(h, 16)));
    ok = await crypto.subtle.verify("HMAC", key, bytes, raw); // constant-time
  }
  let ev = null;
  if (ok) { try { ev = JSON.parse(new TextDecoder().decode(raw)); } catch { ok = false; } }
  const stamp = request.headers.get("X-Cito-Timestamp") ?? "";
  const sent = Date.parse(stamp);
  if (!ok || !ev || stamp !== ev.timestamp || !Number.isFinite(sent) || Math.abs(Date.now() - sent) > 300_000) {
    track(env, ctx, request, { [rejectedMetric]: 1 }, false);
    return new Response("Invalid signature", { status: 401 });
  }
  return ev;
}

function track(env, ctx, request, counts, withVisitor = true) {
  if (!env.STATS) return;
  ctx.waitUntil((async () => {
    try {
      let visitor = null;
      if (withVisitor) {
        // A daily-changing hash: enough to estimate unique visitors, not to identify anyone.
        const raw = [new Date().toISOString().slice(0, 10), request.headers.get("CF-Connecting-IP") ?? "",
          request.headers.get("User-Agent") ?? "", env.ADMIN_TOKEN ?? ""].join("|");
        const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
        visitor = [...new Uint8Array(digest).slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
      }
      await statsStub(env).record(counts, visitor);
    } catch { /* stats are best effort */ }
  })());
}

// Constant-time comparison of the admin token (hashes first so lengths don't leak).
async function tokenOk(env, request) {
  if (!env.ADMIN_TOKEN) return null; // not configured
  const given = (request.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(given)),
    crypto.subtle.digest("SHA-256", enc.encode(env.ADMIN_TOKEN)),
  ]);
  const x = new Uint8Array(a), y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

// ---- Abuse limits ----
// Per-visitor rate limit, kept in this Worker instance's memory. It is approximate: Cloudflare runs the Worker
// in several places and instances, each counting on its own, so a determined visitor gets some multiple of the
// limit. That is enough to stop a script hammering the address; it costs no storage or extra calls.
const RATE_WINDOW_MS = 60_000;
const SITE_PER_MINUTE = 240; // a person using the site with several tabs open stays well under this
const ADMIN_PER_MINUTE = 30;
const rateSeen = new Map(); // "bucket|ip" -> { start, n }

function overLimit(env, request, bucket) {
  const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
  const limit = bucket === "admin" ? ADMIN_PER_MINUTE : Number(env.RATE_LIMIT_PER_MINUTE) || SITE_PER_MINUTE;
  const now = Date.now();
  const key = bucket + "|" + ip;
  let r = rateSeen.get(key);
  if (!r || now - r.start >= RATE_WINDOW_MS) { r = { start: now, n: 0 }; rateSeen.set(key, r); }
  r.n++;
  if (rateSeen.size > 5000) for (const [k, v] of rateSeen) if (now - v.start >= RATE_WINDOW_MS) rateSeen.delete(k);
  return r.n > limit ? Math.max(1, Math.ceil((r.start + RATE_WINDOW_MS - now) / 1000)) : 0; // seconds to wait, or 0
}

// A short hash of the visitor's address for the admin lockout (the address itself is never stored).
async function visitorHash(request) {
  const raw = "admin|" + (request.headers.get("CF-Connecting-IP") ?? "unknown");
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
  return [...new Uint8Array(d).slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Checks the admin token with a lockout after repeated wrong guesses. Returns null when the token is right,
// otherwise the Response to send (503 not configured, 401 wrong, 429 locked out).
async function adminCheck(env, ctx, request, asJson = false) {
  const reply = (status, text, extra = {}) => asJson
    ? new Response(JSON.stringify({ error: text }), { status, headers: { "Content-Type": "application/json", ...NO_STORE, ...extra } })
    : new Response(text, { status, headers: { ...NO_STORE, ...extra } });
  const ok = await tokenOk(env, request);
  if (ok === null) return reply(503, "ADMIN_TOKEN is not set on the Worker");
  if (!env.STATS) return ok ? null : reply(401, "Unauthorized");
  const h = await visitorHash(request);
  const stub = statsStub(env);
  const gate = await stub.adminGate(h);
  if (gate.locked) return reply(429, "Too many wrong tokens. Try again later.", { "Retry-After": String(gate.retry) });
  if (ok) { if (gate.hadFails) ctx.waitUntil(Promise.resolve(stub.adminOk(h)).catch(() => {})); return null; }
  const f = await stub.adminFailed(h);
  return f.locked ? reply(429, "Too many wrong tokens. Try again later.", { "Retry-After": String(f.retry) }) : reply(401, "Unauthorized");
}

// The Cito explorer (admin only): read-only GETs for the games the site uses. Anything about the account
// itself (webhooks, keys, billing) is refused, and every call counts against the same daily cap.
const EXPLORE_OK = /^\/(cs2|valorant|dota2|lol|cod)\/[A-Za-z0-9._~\-/%:,=&?+]*$/;
const EXPLORE_NO = /webhook|\/keys?\b|billing|account|\.\.|\/\//i;

const NO_STORE = { "Cache-Control": "no-store", "X-Robots-Tag": "noindex" };

export default {
  async fetch(request, env, ctx) {
    const headers = cors(env, request);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
    const url = new URL(request.url);

    // ---- Admin dashboard (not linked from the site; the stats need the admin token) ----
    if (request.method === "GET" && url.pathname === "/admin") {
      return new Response(DASHBOARD_HTML, {
        headers: { "Content-Type": "text/html; charset=utf-8", "Referrer-Policy": "no-referrer", ...NO_STORE },
      });
    }
    if (request.method === "GET" && url.pathname === "/admin/stats") {
      const wait = overLimit(env, request, "admin");
      if (wait) return new Response("Too many requests", { status: 429, headers: { ...NO_STORE, "Retry-After": String(wait) } });
      const denied = await adminCheck(env, ctx, request);
      if (denied) return denied;
      if (!env.STATS) return new Response("Stats storage is not configured", { status: 503, headers: NO_STORE });
      const snap = await statsStub(env).snapshot();
      return new Response(JSON.stringify(snap), { headers: { "Content-Type": "application/json", ...NO_STORE } });
    }

    if (request.method === "GET" && url.pathname === "/admin/cito") {
      const hdr = { ...headers, "Content-Type": "application/json", ...NO_STORE };
      const err = (status, error) => new Response(JSON.stringify({ error }), { status, headers: hdr });
      const wait = overLimit(env, request, "admin");
      if (wait) return new Response(JSON.stringify({ error: "Too many requests" }), { status: 429, headers: { ...hdr, "Retry-After": String(wait) } });
      const denied = await adminCheck(env, ctx, request, true);
      if (denied) return denied;
      if (!env.CITO_API_KEY || !env.STATS) return err(503, "Cito is not configured on the Worker");
      const path = url.searchParams.get("path") ?? "";
      if (path.length > 400 || !EXPLORE_OK.test(path) || EXPLORE_NO.test(path)) return err(400, "That path isn't allowed. Use a /cs2, /valorant, /dota2, /lol or /cod path.");
      const r = await statsStub(env).citoExplore(path);
      return new Response(r.ok ? r.text : JSON.stringify({ error: r.error }), { status: r.ok ? 200 : r.status, headers: hdr });
    }

    // ---- Per-visitor rate limit for everything the site calls (the signed Cito webhooks are exempt) ----
    if (!/^\/cito\/(webhook|live-hook)$/.test(url.pathname)) {
      const wait = overLimit(env, request, "site");
      if (wait) {
        track(env, ctx, request, { rate_limited: 1 }, false);
        return new Response("Too many requests", { status: 429, headers: { ...headers, "Retry-After": String(wait), ...NO_STORE } });
      }
    }

    // ---- OpenDota: the live feed (one shared copy for every viewer), plus recent pro matches,
    // one finished match and the hero list for the finished-match fallback. All of it goes
    // through one daily call cap. ----
    const od = request.method === "GET" ? /^\/opendota\/(live|pro|heroes|match\/(\d{6,12}))$/.exec(url.pathname) : null;
    if (od) {
      const origin = request.headers.get("Origin");
      if (env.ALLOWED_ORIGIN && env.ALLOWED_ORIGIN !== "*" && origin !== env.ALLOWED_ORIGIN) {
        track(env, ctx, request, { blocked_requests: 1 }, false);
        return new Response("Forbidden origin", { status: 403, headers });
      }
      if (!env.OPENDOTA_API_KEY || !env.STATS) {
        return new Response(JSON.stringify({ error: "OpenDota is not configured on the Worker" }), {
          status: 503, headers: { ...headers, "Content-Type": "application/json", ...NO_STORE },
        });
      }
      track(env, ctx, request, { requests: 1 });
      const stub = statsStub(env);
      const r = od[1] === "live" ? await stub.openDotaLive() : await stub.openDotaData(od[2] ? "match" : od[1], od[2]);
      return new Response(r.body, {
        status: r.status,
        headers: { ...headers, "Content-Type": "application/json", "Cache-Control": "no-store", ...(r.note ? { "X-Data-Note": r.note } : {}) },
      });
    }

    // ---- Cito (CS2 and Valorant): live feeds, recent-match lists, finished-map stats. Same
    // pattern as OpenDota: one shared trimmed copy, its own daily call cap. ----
    const ci = request.method === "GET"
      ? /^\/cito\/(cs2\/live|valorant\/live|cs2\/past|valorant\/past|valorant\/upcoming|cs2\/maps\/(cs2-match-\d{1,10})|valorant\/match\/(val-match-\d{1,10})|cs2\/snapshot\/(cs2-match-\d{1,10}))$/.exec(url.pathname)
      : null;
    if (ci) {
      const origin = request.headers.get("Origin");
      if (env.ALLOWED_ORIGIN && env.ALLOWED_ORIGIN !== "*" && origin !== env.ALLOWED_ORIGIN) {
        track(env, ctx, request, { blocked_requests: 1 }, false);
        return new Response("Forbidden origin", { status: 403, headers });
      }
      if (!env.CITO_API_KEY || !env.STATS) {
        return new Response(JSON.stringify({ error: "Cito is not configured on the Worker" }), {
          status: 503, headers: { ...headers, "Content-Type": "application/json", ...NO_STORE },
        });
      }
      track(env, ctx, request, { requests: 1 });
      const stub = statsStub(env);
      const what = ci[1];
      const r = what === "cs2/live" ? await stub.citoLive("cs2")
        : what === "valorant/live" ? await stub.citoLive("valorant")
        : what === "cs2/past" ? await stub.citoData("cs2past")
        : what === "valorant/past" ? await stub.citoData("valpast")
        : what === "valorant/upcoming" ? await stub.citoData("valupcoming")
        : ci[2] ? await stub.citoData("cs2maps", ci[2])
        : ci[4] ? await stub.citoSnapshot(ci[4])
        : await stub.citoData("valmatch", ci[3]);
      return new Response(r.body, {
        status: r.status,
        headers: { ...headers, "Content-Type": "application/json", "Cache-Control": "no-store", ...(r.note ? { "X-Data-Note": r.note } : {}) },
      });
    }

    // ---- Cito webhook: signed POSTs from Cito, no browser involved. The signature is a hex
    // HMAC-SHA256 of the raw body keyed with the webhook's secret; the timestamp header must equal
    // the body's and be within 5 minutes. Answers quickly and does the work afterwards. ----
    if (request.method === "POST" && url.pathname === "/cito/webhook") {
      if (!env.CITO_WEBHOOK_SECRET || !env.CITO_API_KEY || !env.STATS) {
        return new Response("Cito webhooks are not configured on the Worker", { status: 503 });
      }
      const ev = await readCitoHook(request, env, ctx, env.CITO_WEBHOOK_SECRET, "hook_rejected");
      if (ev instanceof Response) return ev;
      if (request.headers.get("X-Cito-Test") === "true") track(env, ctx, request, { hook_tests: 1 }, false);
      else ctx.waitUntil(statsStub(env).citoHook(ev).catch(() => {}));
      return new Response("ok");
    }

    // ---- Cito live webhook (test): a second webhook with its own secret, for the round-level events
    // (round started, bomb planted, score and live state). It only logs what arrives, so the content and
    // speed can be checked on the dashboard. It makes no Cito calls and nothing here reaches the site. ----
    if (request.method === "POST" && url.pathname === "/cito/live-hook") {
      if (!env.CITO_LIVE_WEBHOOK_SECRET || !env.STATS) {
        return new Response("The Cito live webhook is not configured on the Worker", { status: 503 });
      }
      const ev = await readCitoHook(request, env, ctx, env.CITO_LIVE_WEBHOOK_SECRET, "live_hook_rejected");
      if (ev instanceof Response) return ev;
      if (request.headers.get("X-Cito-Test") === "true") track(env, ctx, request, { live_hook_tests: 1 }, false);
      else ctx.waitUntil(statsStub(env).citoLiveHook(ev).catch(() => {}));
      return new Response("ok");
    }

    if (request.method !== "POST") return new Response("POST only", { status: 405, headers });

    let path = new URL(request.url).pathname;
    const riot = path.startsWith(RIOT_PREFIX + "/");
    if (riot) path = path.slice(RIOT_PREFIX.length);
    const upstream = UPSTREAMS[path];
    if (!upstream) return new Response("Not found", { status: 404, headers });
    const apiKey = riot ? env.RIOT_API_KEY : env.GRID_API_KEY;
    if (!apiKey) {
      return new Response(`${riot ? "RIOT_API_KEY" : "GRID_API_KEY"} is not set on the Worker`, { status: 503, headers });
    }

    const origin = request.headers.get("Origin");
    if (env.ALLOWED_ORIGIN && env.ALLOWED_ORIGIN !== "*" && origin !== env.ALLOWED_ORIGIN) {
      track(env, ctx, request, { blocked_requests: 1 }, false);
      return new Response("Forbidden origin", { status: 403, headers });
    }

    const body = await request.text();
    if (body.length > MAX_BODY_BYTES) return new Response("Body too large", { status: 413, headers });
    if (/\bmutation\b|\bsubscription\b/i.test(body)) {
      return new Response("Only queries allowed", { status: 400, headers });
    }

    // One shared copy per query inside the Stats Durable Object (the Cache API only works on custom
    // domains, not workers.dev): many viewers share one upstream call, and identical requests that
    // arrive together wait for the same call.
    let r;
    try {
      r = await statsStub(env).gridProxy(upstream, apiKey, body, riot);
    } catch {
      track(env, ctx, request, { requests: 1, upstream_errors: 1 });
      return new Response("Upstream request failed", { status: 502, headers });
    }
    track(env, ctx, request, r.counts);
    return new Response(r.text, { status: r.status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers } });
  },
};
