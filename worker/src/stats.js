// Durable Object (SQLite-backed) that holds everything the Worker needs to remember between
// requests: usage counters for the admin dashboard, the shared OpenDota live-feed copy, and the
// OpenDota daily call cap. One instance ("main") serves the whole Worker, so the cap and the
// cached copy are global, not per Cloudflare data center.
//
// Counters are buffered in memory and written to SQLite every 30 seconds, so heavy traffic
// doesn't burn through the free plan's daily row-write allowance. The tail of a quiet period
// is flushed by an alarm. If the object is evicted mid-buffer, a few seconds of counts are lost.

import { DurableObject } from "cloudflare:workers";

const FLUSH_MS = 30_000;
const KEEP_DAYS = 31;
const DEFAULT_CACHE_SECONDS = 15;
const DEFAULT_DAILY_CAP = 5000;
const BACKOFF_MS = 30_000;
const STALE_MAX_MS = 120_000;

const hourKey = (t = Date.now()) => new Date(t).toISOString().slice(0, 13); // 2026-12-14T16
const dayKey = (t = Date.now()) => new Date(t).toISOString().slice(0, 10); // 2026-12-14

export class Stats extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.buf = new Map(); // "hour|metric" -> pending count
    this.pendingVisitors = []; // "day|hash" not yet written
    this.seen = new Set(); // visitors already written today
    this.seenDay = dayKey();
    this.lastFlush = Date.now();
    this.alarmArmed = false;
    this.lastPrune = "";
    this.live = null; // { at, body } shared OpenDota copy
    this.inflight = null;
    this.backoffUntil = 0;
    this.odUsed = { day: "", n: 0 };
    ctx.blockConcurrencyWhile(async () => {
      this.sql.exec(
        "CREATE TABLE IF NOT EXISTS hourly (hour TEXT NOT NULL, metric TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (hour, metric))"
      );
      this.sql.exec("CREATE TABLE IF NOT EXISTS visitors (day TEXT NOT NULL, h TEXT NOT NULL, PRIMARY KEY (day, h))");
    });
  }

  // ---- counters ----

  // counts: { metric: n }. visitor: an already-hashed id for the unique-visitor estimate, or null.
  record(counts, visitor) {
    for (const [m, n] of Object.entries(counts)) this.add(m, n);
    if (visitor) {
      const day = dayKey();
      if (day !== this.seenDay) { this.seen.clear(); this.seenDay = day; }
      const k = `${day}|${visitor}`;
      if (!this.seen.has(k)) { this.seen.add(k); this.pendingVisitors.push(k); }
    }
    this.maybeFlush();
  }

  add(metric, n = 1) {
    const k = `${hourKey()}|${metric}`;
    this.buf.set(k, (this.buf.get(k) ?? 0) + n);
  }

  maybeFlush() {
    if (Date.now() - this.lastFlush >= FLUSH_MS) this.flush();
    else if (!this.alarmArmed) {
      this.alarmArmed = true;
      this.ctx.storage.setAlarm(Date.now() + FLUSH_MS).catch(() => { this.alarmArmed = false; });
    }
  }

  async alarm() {
    this.alarmArmed = false;
    this.flush();
  }

  flush() {
    this.lastFlush = Date.now();
    if (!this.buf.size && !this.pendingVisitors.length) return;
    const buf = this.buf;
    const visitors = this.pendingVisitors;
    this.buf = new Map();
    this.pendingVisitors = [];
    this.ctx.storage.transactionSync(() => {
      for (const [k, n] of buf) this.upsert(...k.split("|"), n);
      for (const v of visitors) {
        const [day, h] = v.split("|");
        this.sql.exec("INSERT OR IGNORE INTO visitors (day, h) VALUES (?, ?)", day, h);
      }
    });
    this.prune();
  }

  upsert(hour, metric, n) {
    this.sql.exec(
      "INSERT INTO hourly (hour, metric, n) VALUES (?, ?, ?) ON CONFLICT (hour, metric) DO UPDATE SET n = n + excluded.n",
      hour, metric, n
    );
  }

  // Keeps the last ~31 days. Runs at most once a day.
  prune() {
    const day = dayKey();
    if (this.lastPrune === day) return;
    this.lastPrune = day;
    const cutoff = dayKey(Date.now() - KEEP_DAYS * 86400_000);
    this.sql.exec("DELETE FROM hourly WHERE hour < ?", cutoff);
    this.sql.exec("DELETE FROM visitors WHERE day < ?", cutoff);
  }

  // ---- OpenDota live feed: one shared copy, one daily cap ----

  usedToday() {
    const day = dayKey();
    if (this.odUsed.day !== day) {
      const row = this.sql
        .exec("SELECT COALESCE(SUM(n), 0) AS n FROM hourly WHERE metric = 'opendota_calls' AND hour LIKE ?", day + "%")
        .one();
      this.odUsed = { day, n: row.n };
    }
    return this.odUsed.n;
  }

  // Returns { status, body, note? }. Never calls OpenDota more than once per cache window, and
  // never more than the daily cap.
  async openDotaLive() {
    const ttl = (Number(this.env.OPENDOTA_CACHE_SECONDS) || DEFAULT_CACHE_SECONDS) * 1000;
    const cap = Number(this.env.OPENDOTA_DAILY_CAP) || DEFAULT_DAILY_CAP;
    const now = Date.now();
    if (this.live && now - this.live.at < ttl) {
      this.add("cache_hits");
      return { status: 200, body: this.live.body };
    }
    if (this.inflight) return this.inflight;
    const stale = () =>
      this.live && Date.now() - this.live.at < STALE_MAX_MS ? { status: 200, body: this.live.body, note: "stale" } : null;
    if (now < this.backoffUntil) return stale() ?? { status: 503, body: JSON.stringify({ error: "OpenDota is backing off" }) };
    if (this.usedToday() >= cap) {
      this.add("cap_blocked");
      this.maybeFlush();
      return stale() ?? { status: 503, body: JSON.stringify({ error: "OpenDota daily call cap reached" }) };
    }
    this.inflight = this.fetchOpenDota(stale).finally(() => { this.inflight = null; });
    return this.inflight;
  }

  async fetchOpenDota(stale) {
    // Written straight to SQLite so the cap holds even if the object is evicted right after.
    this.upsert(hourKey(), "opendota_calls", 1);
    this.odUsed.n += 1;
    try {
      const base = this.env.OPENDOTA_BASE || "https://api.opendota.com";
      const res = await fetch(`${base}/api/live`, { headers: { Authorization: `Bearer ${this.env.OPENDOTA_API_KEY}` } });
      const text = await res.text();
      if (!res.ok) {
        this.add("upstream_errors");
        if (res.status === 429 || res.status >= 500) this.backoffUntil = Date.now() + BACKOFF_MS;
        this.maybeFlush();
        return stale() ?? { status: 502, body: JSON.stringify({ error: `OpenDota returned ${res.status}` }) };
      }
      // Only league (pro) games matter here; this also keeps the response small.
      const games = JSON.parse(text).filter((g) => g.league_id);
      const body = JSON.stringify(games);
      this.live = { at: Date.now(), body };
      return { status: 200, body };
    } catch {
      this.add("upstream_errors");
      this.backoffUntil = Date.now() + BACKOFF_MS;
      this.maybeFlush();
      return stale() ?? { status: 502, body: JSON.stringify({ error: "OpenDota request failed" }) };
    }
  }

  // ---- dashboard data ----

  snapshot() {
    this.flush();
    const since = dayKey(Date.now() - 30 * 86400_000);
    const hours = {};
    for (const r of this.sql.exec("SELECT hour, metric, n FROM hourly WHERE hour >= ? ORDER BY hour", since)) {
      (hours[r.hour] ??= {})[r.metric] = r.n;
    }
    const visitors = {};
    for (const r of this.sql.exec("SELECT day, COUNT(*) AS c FROM visitors WHERE day >= ? GROUP BY day", since)) visitors[r.day] = r.c;
    return {
      now: Date.now(),
      hours,
      visitors,
      openDota: {
        usedToday: this.usedToday(),
        dailyCap: Number(this.env.OPENDOTA_DAILY_CAP) || DEFAULT_DAILY_CAP,
        cacheSeconds: Number(this.env.OPENDOTA_CACHE_SECONDS) || DEFAULT_CACHE_SECONDS,
        keySet: !!this.env.OPENDOTA_API_KEY,
      },
    };
  }
}
