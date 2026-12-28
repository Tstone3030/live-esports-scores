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
    "Access-Control-Expose-Headers": "X-Data-Note, Retry-After",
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
async function tokenOk(env, request, givenToken = null) {
  if (!env.ADMIN_TOKEN) return null; // not configured
  const given = givenToken ?? (request.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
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
async function adminCheck(env, ctx, request, asJson = false, givenToken = null) {
  const reply = (status, text, extra = {}) => asJson
    ? new Response(JSON.stringify({ error: text }), { status, headers: { "Content-Type": "application/json", ...NO_STORE, ...extra } })
    : new Response(text, { status, headers: { ...NO_STORE, ...extra } });
  const ok = await tokenOk(env, request, givenToken);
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

// ---- Dev environment (only when the Worker is deployed with DEV_GATE set) ----
// The dev Worker serves the site's files and the API from one address, and nothing on it is reachable without the
// admin token: a visitor logs in once at /dev-login and gets a signed cookie. Production never sets DEV_GATE.
const DEV_COOKIE = "__Host-dev_session";
const DEV_SESSION_SECONDS = 14 * 86400;
const DEV_API = /^\/(admin|opendota|cito|riot|series-state|central-data|grid)(\/|$)/;
const devAuthed = new WeakSet(); // requests that already carry a valid dev session

// The site's own address is the dev Worker, so a same-origin request carries no Origin header: a logged-in dev
// request counts as coming from the allowed origin.
function originOk(env, request, origin) {
  if (!env.ALLOWED_ORIGIN || env.ALLOWED_ORIGIN === "*") return true;
  return origin === env.ALLOWED_ORIGIN || devAuthed.has(request);
}

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
async function devSign(env, exp) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.ADMIN_TOKEN), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode("dev-session|" + exp)));
}
async function devCookieOk(env, request) {
  const m = new RegExp("(?:^|;\\s*)" + DEV_COOKIE + "=([0-9]+)\\.([0-9a-f]{64})").exec(request.headers.get("Cookie") ?? "");
  if (!m || Number(m[1]) * 1000 < Date.now()) return false;
  const want = await devSign(env, m[1]);
  let diff = 0; // compared in full, whatever the first mismatch
  for (let i = 0; i < 64; i++) diff |= want.charCodeAt(i) ^ m[2].charCodeAt(i);
  return diff === 0;
}

const LOGIN_PAGE = (msg, next) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>Dev sign in</title>
<style>:root{color-scheme:light dark;--bg:#f5f6f8;--card:#fff;--fg:#14171c;--muted:#5b6472;--accent:#2b6cf6}
@media (prefers-color-scheme:dark){:root{--bg:#0f1115;--card:#1a1d24;--fg:#e8eaed;--muted:#8a93a3}}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--fg);font:16px system-ui,sans-serif}
form{background:var(--card);padding:24px;border-radius:14px;width:min(340px,calc(100vw - 32px));display:grid;gap:12px;box-shadow:0 8px 30px rgba(0,0,0,.18)}
h1{margin:0;font-size:1.1rem}p{margin:0;color:var(--muted);font-size:.85rem}.err{color:#e5484d}
input,button{font:inherit;padding:10px 12px;border-radius:8px;border:1px solid var(--muted);background:transparent;color:var(--fg)}
button{background:var(--accent);border-color:var(--accent);color:#fff;font-weight:600;cursor:pointer}</style></head>
<body><form method="post" action="/dev-login"><h1>Dev environment</h1><p>Enter the admin token to continue.</p>
${msg ? `<p class="err" role="alert">${msg}</p>` : ""}<input type="hidden" name="next" value="${next}">
<input type="password" name="token" autocomplete="current-password" aria-label="Admin token" autofocus required><button>Sign in</button></form></body></html>`;

const safeNext = (n) => (typeof n === "string" && /^\/(?![\/\\])[\w\-./?=&%]*$/.test(n) && !n.startsWith("/dev-login") ? n : "/");

// Returns a Response to send instead of the normal handling, or null to carry on (the request is signed in).
async function devGate(request, env, ctx, url) {
  const plain = { "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow", "Referrer-Policy": "no-referrer" };
  if (/^\/cito\/(webhook|live-hook)$/.test(url.pathname)) return null; // signed deliveries carry their own proof
  if (!env.ADMIN_TOKEN) return new Response("ADMIN_TOKEN is not set on this Worker, so the dev site stays locked.", { status: 503, headers: plain });
  const html = (body, status = 200) => new Response(body, { status, headers: { "Content-Type": "text/html; charset=utf-8", ...plain } });
  if (url.pathname === "/dev-login") {
    const next = safeNext(url.searchParams.get("next"));
    if (request.method === "GET") return html(LOGIN_PAGE("", next));
    if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: plain });
    const wait = overLimit(env, request, "admin");
    if (wait) return html(LOGIN_PAGE("Too many attempts. Wait a moment.", next), 429);
    if (Number(request.headers.get("Content-Length") ?? 0) > 4096) return new Response("Body too large", { status: 413, headers: plain });
    let form;
    try { form = await request.formData(); } catch { return html(LOGIN_PAGE("Something went wrong. Try again.", next), 400); }
    const nextPost = safeNext(form.get("next"));
    const denied = await adminCheck(env, ctx, request, false, String(form.get("token") ?? ""));
    if (denied) {
      const locked = denied.status === 429;
      return html(LOGIN_PAGE(locked ? "Too many wrong tokens. Try again in 15 minutes." : denied.status === 503 ? "ADMIN_TOKEN is not set." : "That token is not right.", nextPost), denied.status === 503 ? 503 : locked ? 429 : 401);
    }
    const exp = Math.floor(Date.now() / 1000) + DEV_SESSION_SECONDS;
    return new Response(null, { status: 303, headers: { ...plain, Location: nextPost, "Set-Cookie": `${DEV_COOKIE}=${exp}.${await devSign(env, exp)}; Path=/; Max-Age=${DEV_SESSION_SECONDS}; HttpOnly; Secure; SameSite=Strict` } });
  }
  if (url.pathname === "/dev-logout") {
    return new Response(null, { status: 303, headers: { ...plain, Location: "/dev-login", "Set-Cookie": `${DEV_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict` } });
  }
  if (await devCookieOk(env, request)) { devAuthed.add(request); return null; }
  if (request.method === "GET" && (!DEV_API.test(url.pathname) || url.pathname === "/admin") && (request.headers.get("Accept") ?? "").includes("text/html")) {
    return new Response(null, { status: 303, headers: { ...plain, Location: "/dev-login?next=" + encodeURIComponent(safeNext(url.pathname + url.search)) } });
  }
  return new Response("Sign in at /dev-login", { status: 401, headers: plain });
}

// The site's files (dev only). config.js is rewritten so the site talks to this same address, and a DEV badge marks the page.
async function devAsset(request, env, url) {
  const res = await env.ASSETS.fetch(request);
  const out = new Response(res.body, res);
  out.headers.set("X-Robots-Tag", "noindex, nofollow");
  out.headers.set("Cache-Control", "no-store");
  if (url.pathname !== "/config.js" || !res.ok) return out;
  let js = await res.text();
  js = js.replace(/WORKER_URL:\s*"[^"]*"/, `WORKER_URL: ${JSON.stringify(url.origin)}`);
  js += `\nwindow.CONFIG.ENV = "dev";\ndocument.addEventListener("DOMContentLoaded", function () {\n  document.title = "[DEV] " + document.title;\n  var b = document.createElement("div"); b.textContent = "DEV"; b.title = "Dev environment. Click to sign out."; b.setAttribute("role", "link");\n  b.style.cssText = "position:fixed;right:10px;bottom:10px;z-index:99999;background:#f59e0b;color:#111;font:700 11px/1 system-ui,sans-serif;letter-spacing:.08em;padding:5px 8px;border-radius:6px;opacity:.9;cursor:pointer";\n  b.addEventListener("click", function () { location.href = "/dev-logout"; });\n  document.body.appendChild(b);\n});\n`;
  const h = new Headers(out.headers);
  h.set("Content-Type", "application/javascript; charset=utf-8");
  h.delete("Content-Length");
  return new Response(js, { status: 200, headers: h });
}

export default {
  async fetch(request, env, ctx) {
    const headers = cors(env, request);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
    const url = new URL(request.url);

    // ---- Dev environment: everything is behind the admin token login, and the site's files are served from here ----
    if (env.DEV_GATE) {
      const gated = await devGate(request, env, ctx, url);
      if (gated) return gated;
      if (env.ASSETS && (request.method === "GET" || request.method === "HEAD") && !DEV_API.test(url.pathname)) return devAsset(request, env, url);
    }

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

    // ---- Dota 2 players' usual roles, from their recent tournament games on OpenDota. Dev environment only for now. ----
    if (env.DEV_GATE && request.method === "GET" && url.pathname === "/opendota/roles") {
      if (!originOk(env, request, request.headers.get("Origin"))) return new Response("Forbidden origin", { status: 403, headers });
      const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { ...headers, "Content-Type": "application/json", ...NO_STORE } });
      if (!env.OPENDOTA_API_KEY || !env.STATS) return reply(503, { error: "OpenDota is not configured on the Worker" });
      const ids = [...new Set((url.searchParams.get("ids") ?? "").split(","))];
      if (ids.length > 20 || !ids.every((id) => /^\d{1,10}$/.test(id))) return reply(400, { error: "ids must be up to 20 account ids" });
      track(env, ctx, request, { requests: 1 });
      return reply(200, { players: await statsStub(env).playerRoles(ids) });
    }

    // ---- OpenDota: the live feed (one shared copy for every viewer), plus recent pro matches,
    // one finished match and the hero list for the finished-match fallback. All of it goes
    // through one daily call cap. ----
    const od = request.method === "GET" ? /^\/opendota\/(live|pro|heroes|match\/(\d{6,12}))$/.exec(url.pathname) : null;
    if (od) {
      const origin = request.headers.get("Origin");
      if (!originOk(env, request, origin)) {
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

    // ---- Dota 2 players' Steam accounts from GRID, to match OpenDota's players to GRID's. Only player ids go in,
    // and one stored copy per player is shared by every viewer. ----
    if (request.method === "GET" && url.pathname === "/grid/steam") {
      const origin = request.headers.get("Origin");
      if (!originOk(env, request, origin)) {
        track(env, ctx, request, { blocked_requests: 1 }, false);
        return new Response("Forbidden origin", { status: 403, headers });
      }
      const json = { ...headers, "Content-Type": "application/json", ...NO_STORE };
      const reply = (status, body, extra = {}) => new Response(JSON.stringify(body), { status, headers: { ...json, ...extra } });
      if (!env.GRID_API_KEY || !env.STATS) return reply(503, { error: "GRID is not configured on the Worker" });
      const ids = [...new Set((url.searchParams.get("ids") ?? "").split(","))].sort();
      if (ids.length > 20 || !ids.every((id) => /^\d{1,9}$/.test(id))) return reply(400, { error: "ids must be up to 20 player ids" });
      const r = await statsStub(env).steamAccounts(UPSTREAMS["/central-data"], env.GRID_API_KEY, ids);
      track(env, ctx, request, r.counts);
      // Some players already stored is still an answer: the site asks again later for the rest.
      const status = Object.keys(r.players).length ? 200 : r.status;
      return reply(status, { players: r.players }, r.retry ? { "Retry-After": String(r.retry) } : {});
    }

    // ---- Cito (CS2 and Valorant): live feeds, recent-match lists, finished-map stats. Same
    // pattern as OpenDota: one shared trimmed copy, its own daily call cap. ----
    const ci = request.method === "GET"
      ? /^\/cito\/(cs2\/live|valorant\/live|cs2\/past|valorant\/past|valorant\/upcoming|cs2\/maps\/(cs2-match-\d{1,10})|valorant\/match\/(val-match-\d{1,10})|cs2\/snapshot\/(cs2-match-\d{1,10}))$/.exec(url.pathname)
      : null;
    if (ci) {
      const origin = request.headers.get("Origin");
      if (!originOk(env, request, origin)) {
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
    if (!originOk(env, request, origin)) {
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
    return new Response(r.text, { status: r.status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...(r.retry ? { "Retry-After": String(r.retry) } : {}), ...headers } });
  },
};
