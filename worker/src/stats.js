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
const PRO_CACHE_MS = 120_000; // recent pro matches: refreshed at most every 2 minutes
const PRO_STALE_MS = 30 * 60_000;
const HEROES_KEEP_MS = 7 * 86400_000;
const MATCH_KEEP_DAYS = 60; // finished matches never change, so they are kept and served from here

// Trimmed copies of OpenDota's responses: only what the site shows. A full match is ~280 KB.
function trimPro(rows) {
  return rows.map((m) => ({
    match_id: m.match_id, series_id: m.series_id, series_type: m.series_type, leagueid: m.leagueid, league_name: m.league_name,
    radiant_name: m.radiant_name, dire_name: m.dire_name, radiant_win: m.radiant_win, radiant_score: m.radiant_score,
    dire_score: m.dire_score, start_time: m.start_time, duration: m.duration,
  }));
}
function trimMatch(m) {
  return {
    match_id: m.match_id, series_id: m.series_id, series_type: m.series_type, leagueid: m.leagueid, start_time: m.start_time,
    duration: m.duration, radiant_win: m.radiant_win, radiant_score: m.radiant_score, dire_score: m.dire_score,
    radiant_name: m.radiant_name ?? m.radiant_team?.name ?? null, dire_name: m.dire_name ?? m.dire_team?.name ?? null,
    players: (m.players ?? []).map((p) => ({
      account_id: p.account_id, player_slot: p.player_slot, isRadiant: p.isRadiant, name: p.name, personaname: p.personaname,
      hero_id: p.hero_id, kills: p.kills, deaths: p.deaths, assists: p.assists, net_worth: p.net_worth, total_xp: p.total_xp,
      level: p.level, last_hits: p.last_hits, denies: p.denies, hero_damage: p.hero_damage,
    })),
  };
}
const matchIsFinal = (m) => typeof m.radiant_win === "boolean" && Array.isArray(m.players) && m.players.length === 10;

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
    this.pro = null; // { at, body } shared recent-pro-matches copy
    this.inflightData = new Map(); // key -> promise, so simultaneous viewers share one call
    ctx.blockConcurrencyWhile(async () => {
      this.sql.exec(
        "CREATE TABLE IF NOT EXISTS hourly (hour TEXT NOT NULL, metric TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (hour, metric))"
      );
      this.sql.exec("CREATE TABLE IF NOT EXISTS od_cache (key TEXT PRIMARY KEY, body TEXT NOT NULL, at INTEGER NOT NULL)");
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
    this.sql.exec("DELETE FROM od_cache WHERE at < ?", Date.now() - MATCH_KEEP_DAYS * 86400_000);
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

  // ---- OpenDota finished-match data: recent pro matches, one match, the hero list ----

  // One counted, capped OpenDota GET. { ok, text } or { ok: false, status, error }.
  async odGet(path) {
    const cap = Number(this.env.OPENDOTA_DAILY_CAP) || DEFAULT_DAILY_CAP;
    if (Date.now() < this.backoffUntil) return { ok: false, status: 503, error: "OpenDota is backing off" };
    if (this.usedToday() >= cap) {
      this.add("cap_blocked");
      this.maybeFlush();
      return { ok: false, status: 503, error: "OpenDota daily call cap reached" };
    }
    this.upsert(hourKey(), "opendota_calls", 1);
    this.odUsed.n += 1;
    try {
      const base = this.env.OPENDOTA_BASE || "https://api.opendota.com";
      const res = await fetch(base + path, { headers: { Authorization: `Bearer ${this.env.OPENDOTA_API_KEY}` } });
      const text = await res.text();
      if (!res.ok) {
        if (res.status !== 404) this.add("upstream_errors");
        if (res.status === 429 || res.status >= 500) this.backoffUntil = Date.now() + BACKOFF_MS;
        this.maybeFlush();
        return { ok: false, status: res.status === 404 ? 404 : 502, error: `OpenDota returned ${res.status}` };
      }
      return { ok: true, text };
    } catch {
      this.add("upstream_errors");
      this.backoffUntil = Date.now() + BACKOFF_MS;
      this.maybeFlush();
      return { ok: false, status: 502, error: "OpenDota request failed" };
    }
  }

  shared(key, fn) {
    let p = this.inflightData.get(key);
    if (!p) {
      p = fn().finally(() => this.inflightData.delete(key));
      this.inflightData.set(key, p);
    }
    return p;
  }

  persisted(key, maxAgeMs) {
    const row = this.sql.exec("SELECT body, at FROM od_cache WHERE key = ?", key).toArray()[0];
    return row && (!maxAgeMs || Date.now() - row.at < maxAgeMs) ? row.body : null;
  }

  keep(key, body) {
    this.sql.exec("INSERT OR REPLACE INTO od_cache (key, body, at) VALUES (?, ?, ?)", key, body, Date.now());
  }

  // kind: "pro" | "heroes" | "match" (with id). Returns { status, body, note? }.
  async openDotaData(kind, id) {
    const err = (r) => ({ status: r.status, body: JSON.stringify({ error: r.error }) });
    if (kind === "pro") {
      if (this.pro && Date.now() - this.pro.at < PRO_CACHE_MS) {
        this.add("cache_hits");
        return { status: 200, body: this.pro.body };
      }
      return this.shared("pro", async () => {
        const r = await this.odGet("/api/proMatches");
        if (!r.ok) return this.pro && Date.now() - this.pro.at < PRO_STALE_MS ? { status: 200, body: this.pro.body, note: "stale" } : err(r);
        this.pro = { at: Date.now(), body: JSON.stringify(trimPro(JSON.parse(r.text))) };
        return { status: 200, body: this.pro.body };
      });
    }
    if (kind === "heroes") {
      const have = this.persisted("heroes", HEROES_KEEP_MS);
      if (have) { this.add("cache_hits"); return { status: 200, body: have }; }
      return this.shared("heroes", async () => {
        const r = await this.odGet("/api/constants/heroes");
        if (!r.ok) {
          const old = this.persisted("heroes", 0);
          return old ? { status: 200, body: old, note: "stale" } : err(r);
        }
        const out = {};
        for (const h of Object.values(JSON.parse(r.text))) out[h.id] = h.localized_name;
        const body = JSON.stringify(out);
        this.keep("heroes", body);
        return { status: 200, body };
      });
    }
    // One finished match. Only a complete one is kept; a match OpenDota hasn't finished
    // processing yet is passed through once and asked for again later.
    const key = "match:" + id;
    const have = this.persisted(key, 0);
    if (have) { this.add("cache_hits"); return { status: 200, body: have }; }
    return this.shared(key, async () => {
      const r = await this.odGet("/api/matches/" + id);
      if (!r.ok) return err(r);
      const m = trimMatch(JSON.parse(r.text));
      const body = JSON.stringify(m);
      if (!matchIsFinal(m)) return { status: 202, body, note: "incomplete" };
      this.keep(key, body);
      return { status: 200, body };
    });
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
