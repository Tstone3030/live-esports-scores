// Durable Object (SQLite-backed) that holds everything the Worker needs to remember between
// requests: usage counters for the admin dashboard, the shared OpenDota live-feed copy, and the
// OpenDota daily call cap. One instance ("main") serves the whole Worker, so the cap and the
// cached copy are global, not per Cloudflare data center.
//
// Counters are buffered in memory and written to SQLite every 30 seconds, so heavy traffic
// doesn't burn through the free plan's daily row-write allowance. The tail of a quiet period
// is flushed by an alarm. If the object is evicted mid-buffer, a few seconds of counts are lost.

import { DurableObject } from "cloudflare:workers";
import { ttlFor } from "./ttl.js";

const FLUSH_MS = 30_000;
const KEEP_DAYS = 31;
const DEFAULT_CACHE_SECONDS = 10;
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

// ---- Cito (CS2 and Valorant) ----
const CITO_DEFAULT_CAP = 8000; // Cito Pro allows 250,000 calls a month, about 8,300 a day
const CITO_DEFAULT_CACHE_SECONDS = 15;
const CITO_LIST_CACHE_MS = 120_000; // recent-match lists are refreshed at most every 2 minutes
const CITO_LIST_STALE_MS = 30 * 60_000;
const CITO_UPCOMING_CACHE_MS = 300_000; // the schedule changes slowly: refreshed at most every 5 minutes

// A Cito path with ids and query strings removed, so calls can be counted by endpoint on the dashboard.
const citoEndpoint = (path) => String(path).split("?")[0].replace(/\/[^/]*\d{3,}[^/]*/g, "/:id").replace(/\/[0-9a-f-]{20,}/gi, "/:id");

const citoRows = (json) => (Array.isArray(json?.data) ? json.data : json?.data?.matches ?? []);
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);

// Cito's payloads carry odds, logos and streams (a live CS2 list is ~150 KB). Keep what the site shows.
function trimCs2Live(rows) {
  return rows.map((m) => ({
    id: m.matchId ?? m.id, event: m.eventName, bo: m.bestOf,
    t1: m.team1Name, t2: m.team2Name, t1Id: m.team1Id, t2Id: m.team2Id,
    s1: num(m.score?.team1) ?? num(m.team1Score) ?? 0, s2: num(m.score?.team2) ?? num(m.team2Score) ?? 0,
    map: m.currentMap ?? null, round: num(m.currentRound),
    left: num(m.roundTimeLeft) ?? num(m.roundTimeSeconds), // seconds left in the round, counts down
    m1: num(m.currentMapScore?.team1), m2: num(m.currentMapScore?.team2),
    ct: num(m.currentScoreCt), t: num(m.currentScoreT), ctTeam: m.ctTeam ?? null,
    at: m.latestSnapshotAt ?? null, starts: m.startsAt ?? null, live: m.liveDataAvailable !== false,
    l1: m.teams?.team1LogoUrl ?? m.team1LogoUrl ?? null, l2: m.teams?.team2LogoUrl ?? m.team2LogoUrl ?? null,
  }));
}
function trimCs2Past(rows) {
  return rows.map((m) => ({
    id: m.id, event: m.eventName, bo: m.bestOf, status: m.status, start: m.startsAt, end: m.endsAt,
    t1: m.team1Name, t2: m.team2Name, t1Id: m.team1Id, t2Id: m.team2Id, s1: num(m.team1Score) ?? 0, s2: num(m.team2Score) ?? 0,
    stats: m.dataAvailability?.playerStats?.dataAvailable === true,
    why: m.dataAvailability?.playerStats?.unavailableReason ?? null,
  }));
}
function trimCs2Maps(rows) {
  return rows.filter((mp) => mp.status !== "map_not_played").map((mp) => ({
    n: mp.mapNumber, name: mp.mapName, status: mp.status, s1: num(mp.team1Score), s2: num(mp.team2Score), rounds: num(mp.durationRounds),
    players: (mp.playerStats ?? []).map((p) => ({
      team: p.teamName, teamId: p.teamId, name: p.playerName, k: p.kills, d: p.deaths, a: p.assists, hs: p.headshots,
      fk: p.firstKills, fd: p.firstDeaths, adr: p.adr, kast: p.kast, rating: p.rating,
    })),
  }));
}
const valLine = (p) => ({
  side: p.teamSide ?? p.team_side, tag: p.teamTag ?? p.team_tag ?? null, nick: p.nick ?? p.handle, agent: p.agent,
  k: p.kills, d: p.deaths, a: p.assists, acs: p.acs, adr: p.adr, kast: p.kast, hs: p.hsPct ?? p.hs_pct, fk: p.fk, fd: p.fd, rating: p.rating,
});
function trimValLive(rows) {
  return rows.map((m) => ({
    id: m.id, event: m.event_name, stage: m.stage_name, bo: m.best_of, status: m.status,
    t1: m.teams?.team1_name, t2: m.teams?.team2_name, tag1: m.teams?.team1_tag ?? null, tag2: m.teams?.team2_tag ?? null,
    s1: num(m.score?.team1) ?? 0, s2: num(m.score?.team2) ?? 0, starts: m.starts_at ?? null, at: m.last_synced_at ?? null,
    l1: m.teams?.team1_logo_url ?? null, l2: m.teams?.team2_logo_url ?? null,
    games: (m.games ?? []).map((g, i) => {
      const s1 = num(g.team1_score ?? g.team1Score), s2 = num(g.team2_score ?? g.team2Score);
      const out = { map: g.map, s1, s2, dur: g.duration ?? null };
      // Cito has no player stats while a map is being played, but it does list the players and their agents.
      const decided = (num(m.score?.team1) ?? 0) + (num(m.score?.team2) ?? 0);
      if (i === decided && (s1 ?? 0) + (s2 ?? 0) > 0 && !/^completed$/i.test(m.status ?? "")) {
        out.players = (g.players ?? []).map((p) => ({ nick: p.nick ?? p.handle ?? null, agent: p.agent ?? null, side: p.teamSide ?? p.team_side ?? null, tag: p.teamTag ?? p.team_tag ?? null })).filter((p) => p.nick && p.side);
      } else if (i < decided && (g.players ?? []).filter((p) => p.kills != null).length >= 8) {
        // A map that has ended while the match goes on: Cito adds its player stats to the live row a little later.
        out.players = (g.players ?? []).map(valLine).filter((p) => p.nick && p.side);
      }
      return out;
    }),
  }));
}
// One finished Valorant match, with player lines (kept in storage; the list leaves them out).
function trimValMatch(m) {
  return {
    ...trimValLive([m])[0],
    games: (m.games ?? []).map((g) => ({
      map: g.map, s1: num(g.team1Score ?? g.team1_score), s2: num(g.team2Score ?? g.team2_score), dur: g.duration ?? null,
      players: (g.players ?? []).map(valLine),
    })),
  };
}
const valMatchIsFinal = (m) =>
  /^completed$/i.test(m.status ?? "") && (m.games ?? []).length > 0 && m.games.every((g) => (g.players ?? []).length >= 8);

// ---- Cito webhooks: end-of-map CS2 stats snapshots ----
const LIVE_HOOK_LOG_MAX = 60; // live webhook (test): deliveries kept for the dashboard
const LIVE_HOOK_SAMPLE_MAX = 3000; // ...and characters kept of a sample payload
const LIVE_HOOK_TYPES_MAX = 12; // ...and event types counted separately
const HOOK_SEEN_MAX = 400; // event ids remembered, to skip repeats (Cito retries reuse the id)
const SNAP_EVERY_ROUNDS = 4;
const CITO_LIVE_MAPS_MS = 60_000; // a live match's map list is shared for this long
const HOOK_LOG_MAX = 60; // recent webhook deliveries kept for the dashboard // insurance reads during a map; the one that counts is taken when the map ends
const SNAP_ENDGAME_DELAY_MS = 3000; // a map can end on any round once a team has 12: read right after each of those rounds
const SNAP_FINAL_DELAY_MS = 4000; // let Cito's scoreboard include the last round before the final read
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One live scoreboard reduced to the per-player lines the site shows. entryKills stands in for
// first bloods. rounds is how many rounds the lines cover (every player's roundsPlayed).
function trimScoreboard(sb) {
  const teams = (sb.teams ?? []).map((t) => ({ id: t.id, name: t.name, mapScore: num(t.mapScore) }));
  const nameOf = new Map(teams.map((t) => [t.id, t.name]));
  const players = (sb.players ?? []).map((p) => ({
    team: nameOf.get(p.teamId) ?? null, teamId: p.teamId, name: p.name ?? p.nick, k: p.kills, d: p.deaths, a: p.assists, hs: p.headshots,
    fk: p.entryKills, fd: p.entryDeaths, adr: p.adr, kast: p.kast, rating: p.rating, rp: num(p.roundsPlayed),
  }));
  return { n: num(sb.currentGame), name: sb.game?.map ?? null, teams, rounds: Math.max(0, ...players.map((p) => p.rp ?? 0)), players };
}

const hourKey = (t = Date.now()) => new Date(t).toISOString().slice(0, 13); // 2026-12-14T16
const dayKey = (t = Date.now()) => new Date(t).toISOString().slice(0, 10); // 2026-12-14

const GRID_CACHE_MAX = 300; // shared GRID/Riot answers kept in memory
const GRID_PER_MINUTE = 18; // GRID allows about 20 calls a minute per key: keep a little under it, for every viewer together
const ADMIN_FAILS = 5; // wrong admin tokens from one visitor before a lockout...
const ADMIN_FAIL_WINDOW_MS = 15 * 60_000; // ...counted within this long
const ADMIN_LOCK_MS = 15 * 60_000; // ...and how long the lockout lasts
const GRID_STALE_MS = 5 * 60_000; // an expired copy is served instead of an error for this long when GRID fails or rate-limits
const STEAM_KEEP_MS = 7 * 86400_000; // a player's Steam accounts are kept this long...
const STEAM_NONE_MS = 86400_000; // ...and "GRID lists none" is asked again after this
const ROLE_KEEP_MS = 3 * 86400_000; // a Dota 2 player's usual role is kept this long (a day when there are no games to go by)
const ROLE_GAMES = 15; // tournament games looked at, newest counting most
const ROLE_DECAY = 0.8;
const CORE_LAST_HITS_PER_MINUTE = 4; // in a side lane, farming at least this fast means core rather than support

// Share of recent games in each role [Carry, Mid, Offlaner, Soft support, Hard support], or [] with nothing to go by.
// OpenDota's lane_role: 1 safe lane, 2 mid, 3 off lane.
export function roleShares(games) {
  const used = games
    .filter((g) => [1, 2, 3].includes(g.lane_role) && g.duration > 600 && g.last_hits != null)
    .sort((a, b) => b.start_time - a.start_time)
    .slice(0, ROLE_GAMES);
  const w = [0, 0, 0, 0, 0];
  used.forEach((g, i) => {
    const core = g.last_hits / (g.duration / 60) >= CORE_LAST_HITS_PER_MINUTE;
    const role = g.lane_role === 2 ? 2 : g.lane_role === 1 ? (core ? 1 : 5) : core ? 3 : 4;
    w[role - 1] += ROLE_DECAY ** i;
  });
  const total = w.reduce((a, b) => a + b, 0);
  return total ? w.map((v) => Math.round((v / total) * 1000) / 1000) : [];
}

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
    this.hookSeen = []; // recent webhook event ids
    this.lh = null; // live webhook (test) log, loaded when first needed
    this.lhDirty = false;
    this.ci = {}; // Cito: key -> { at, body } shared copies of the live feeds and recent-match lists
    this.ciUsed = { day: "", n: 0 };
    this.ciBackoffUntil = 0;
    this.gridCalls = { g: [], r: [] }; // when the last upstream GRID / Riot calls were made (a minute's worth)
    this.gridPeak = null; // busiest minute of GRID calls today: { day, n }, loaded when first needed
    this.gridPeakDirty = false;
    this.hourPeak = { hour: "", n: 0 }; // busiest minute of GRID calls in the current hour, written to the hourly table
    this.hourPeakDirty = false;
    ctx.blockConcurrencyWhile(async () => {
      this.sql.exec(
        "CREATE TABLE IF NOT EXISTS hourly (hour TEXT NOT NULL, metric TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (hour, metric))"
      );
      this.sql.exec("CREATE TABLE IF NOT EXISTS od_cache (key TEXT PRIMARY KEY, body TEXT NOT NULL, at INTEGER NOT NULL)");
      this.sql.exec("CREATE TABLE IF NOT EXISTS visitors (day TEXT NOT NULL, h TEXT NOT NULL, PRIMARY KEY (day, h))");
      this.sql.exec("CREATE TABLE IF NOT EXISTS admin_fail (h TEXT PRIMARY KEY, n INTEGER NOT NULL, first INTEGER NOT NULL, until INTEGER NOT NULL)");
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
    if (this.hourPeakDirty && this.hourPeak.n) { this.hourPeakDirty = false; this.upsertMax(this.hourPeak.hour, "grid_peak", this.hourPeak.n); }
    if (this.gridPeakDirty && this.gridPeak) { this.gridPeakDirty = false; this.keep("gridpeak", JSON.stringify(this.gridPeak)); }
    if (this.lhDirty && this.lh) { this.lhDirty = false; this.keep("livehook", JSON.stringify(this.lh)); } // kept at most every 30 s, not per event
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

  // Like upsert, but keeps the largest value instead of adding (used for "busiest minute" figures).
  upsertMax(hour, metric, n) {
    this.sql.exec(
      "INSERT INTO hourly (hour, metric, n) VALUES (?, ?, ?) ON CONFLICT (hour, metric) DO UPDATE SET n = MAX(n, excluded.n)",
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

  // ---- Cito: live CS2 / Valorant feeds, recent-match lists, finished-map stats ----

  citoUsedToday() {
    const day = dayKey();
    if (this.ciUsed.day !== day) {
      const row = this.sql
        .exec("SELECT COALESCE(SUM(n), 0) AS n FROM hourly WHERE metric = 'cito_calls' AND hour LIKE ?", day + "%")
        .one();
      this.ciUsed = { day, n: row.n };
    }
    return this.ciUsed.n;
  }

  // One counted, capped Cito GET. { ok, text } or { ok: false, status, error }.
  async ciGet(path, kind) {
    const cap = Number(this.env.CITO_DAILY_CAP) || CITO_DEFAULT_CAP;
    if (Date.now() < this.ciBackoffUntil) return { ok: false, status: 503, error: "Cito is backing off" };
    if (this.citoUsedToday() >= cap) {
      this.add("cap_blocked");
      this.maybeFlush();
      return { ok: false, status: 503, error: "Cito daily call cap reached" };
    }
    this.upsert(hourKey(), "cito_calls", 1); // straight to SQLite so the cap holds across evictions
    this.ciUsed.n += 1;
    // What the call was for, so the dashboard can show where the credits go.
    this.add(kind ?? (/\/scoreboard$/.test(path) ? "cito_calls_snap" : /\/live(\?|$)/.test(path) ? "cito_calls_live" : /\/past\?/.test(path) ? "cito_calls_past" : "cito_calls_detail"));
    this.add("cito_ep:" + citoEndpoint(path)); // which endpoint, for the dashboard's per-endpoint table
    this.maybeFlush(); // Cito calls can happen with no page traffic, so make sure these counters get saved
    try {
      const base = this.env.CITO_BASE || "https://api.citoapi.com/api/v1";
      const res = await fetch(base + path, { headers: { "x-api-key": this.env.CITO_API_KEY } });
      const text = await res.text();
      if (!res.ok) {
        if (res.status !== 404) this.add("upstream_errors");
        if (res.status === 429 || res.status >= 500) this.ciBackoffUntil = Date.now() + BACKOFF_MS;
        this.maybeFlush();
        return { ok: false, status: res.status === 404 ? 404 : 502, error: `Cito returned ${res.status}` };
      }
      return { ok: true, text };
    } catch {
      this.add("upstream_errors");
      this.ciBackoffUntil = Date.now() + BACKOFF_MS;
      this.maybeFlush();
      return { ok: false, status: 502, error: "Cito request failed" };
    }
  }

  // One read-only call from the admin Cito explorer.
  async citoExplore(path) { return this.ciGet(path, "cito_calls_explore"); }

  // GRID / Riot GraphQL answers, shared by everyone. Kept in memory only (no storage writes): a restart
  // just means one fresh call. Returns the body to send and the counters to record.
  grid = new Map(); // key -> { status, text, exp }
  gridFlight = new Map(); // key -> promise of the upstream call in progress
  async gridProxy(upstream, apiKey, body, riot) {
    const key = (riot ? "r|" : "g|") + upstream + "|" + body;
    const now = Date.now();
    const hit = this.grid.get(key);
    if (hit && hit.exp > now) return { status: hit.status, text: hit.text, counts: { requests: 1, cache_hits: 1 } };
    let flight = this.gridFlight.get(key);
    if (flight) { // the same question is already on its way: wait for that answer
      const r = await flight;
      return { status: r.status, text: r.text, counts: { requests: 1, cache_hits: 1 } };
    }
    // One budget for all viewers: past it, an older copy is served if there is one, otherwise the caller is told to retry.
    if (!this.gridAllow(riot)) {
      const counts = { requests: 1, grid_throttled: 1 };
      if (hit && now - hit.exp < GRID_STALE_MS) return { status: hit.status, text: hit.text, counts, stale: true };
      const retry = this.gridWait(riot); // when the oldest call in the minute leaves the window, so a slot frees up
      return { status: 429, text: JSON.stringify({ errors: [{ message: "Busy: too many requests to the data provider. Try again in a few seconds.", extensions: { retryAfter: retry } }] }), counts, retry };
    }
    flight = this.gridFetch(key, upstream, apiKey, body);
    this.gridFlight.set(key, flight);
    let r;
    try { r = await flight; } finally { this.gridFlight.delete(key); }
    const counts = { requests: 1, [riot ? "riot_calls" : "grid_calls"]: 1, ...(r.failed ? { upstream_errors: 1 } : {}) };
    if (r.failed && hit && now - hit.exp < GRID_STALE_MS) return { status: hit.status, text: hit.text, counts, stale: true };
    return { status: r.status, text: r.text, counts };
  }
  // The Steam accounts GRID links to Dota 2 players, so the site can match OpenDota's players to GRID's exactly.
  // One stored copy per player for every visitor; only the players not stored yet are asked for, all in one call.
  // Returns { status, players: { id: [steamId64] }, counts, retry? }. Players it couldn't look up are left out.
  async steamAccounts(upstream, apiKey, ids) {
    const players = {}, missing = [];
    for (const id of ids) {
      const body = this.persisted("steam:" + id, STEAM_KEEP_MS);
      const list = body && JSON.parse(body);
      if (list && (list.length || this.persisted("steam:" + id, STEAM_NONE_MS))) players[id] = list;
      else missing.push(id);
    }
    if (!missing.length) return { status: 200, players, counts: { requests: 1, cache_hits: 1 } };
    const r = await this.shared("steam:" + missing.join(","), () => this.steamLookup(upstream, apiKey, missing));
    return { ...r, players: { ...players, ...r.players }, counts: { requests: 1, ...r.counts } };
  }

  async steamLookup(upstream, apiKey, ids) {
    if (!this.gridAllow(false)) return { status: 429, players: {}, counts: { grid_throttled: 1 }, retry: this.gridWait(false) };
    const query = "query PlayerSteam { " +
      ids.map((id) => `p${id}: player(id: "${id}") { externalLinks { dataProvider { name } externalEntity { id } } }`).join(" ") + " }";
    const failed = { status: 502, players: {}, counts: { grid_calls: 1, upstream_errors: 1 } };
    let json;
    try {
      const res = await fetch(upstream, { method: "POST", headers: { "Content-Type": "application/json", "x-api-key": apiKey }, body: JSON.stringify({ query }) });
      if (!res.ok) return failed;
      json = await res.json();
    } catch {
      return failed;
    }
    const players = {};
    for (const id of ids) {
      const p = json.data?.["p" + id];
      // A player GRID refuses or doesn't know empties the whole answer: remember "none" so the next call leaves them out.
      const refused = (json.errors ?? []).some((e) => e.path?.[0] === "p" + id && /PERMISSION_DENIED|NOT_FOUND/.test(e.extensions?.errorType ?? ""));
      if (!p && !refused) continue;
      const list = (p?.externalLinks ?? [])
        .filter((l) => l.dataProvider?.name === "STEAM" && /^\d{17}$/.test(l.externalEntity?.id ?? ""))
        .map((l) => l.externalEntity.id);
      this.keep("steam:" + id, JSON.stringify(list));
      players[id] = list;
    }
    return Object.keys(players).length ? { status: 200, players, counts: { grid_calls: 1 } } : failed;
  }

  // Usual roles for Dota 2 players (OpenDota account ids): one call each, stored and shared by every viewer.
  // Players OpenDota couldn't be asked about (cap or error) are left out.
  async playerRoles(ids) {
    const players = {};
    await Promise.all(ids.map(async (id) => {
      const key = "role:" + id;
      let body = this.persisted(key, ROLE_KEEP_MS);
      if (body === "[]" && !this.persisted(key, STEAM_NONE_MS)) body = null;
      if (!body) {
        body = await this.shared(key, async () => {
          const r = await this.odGet(`/api/players/${id}/matches?lobby_type=1&limit=30&significant=0&project=lane_role&project=last_hits&project=duration&project=start_time`);
          if (!r.ok) return null;
          let games;
          try { games = JSON.parse(r.text); } catch { return null; }
          if (!Array.isArray(games)) return null;
          const made = JSON.stringify(roleShares(games));
          this.keep(key, made);
          return made;
        });
      } else this.add("cache_hits");
      if (body) players[id] = JSON.parse(body);
    }));
    this.maybeFlush();
    return players;
  }

  // Counts a real upstream call against the per-minute budget. False once the budget for this key is used up.
  gridAllow(riot) {
    const limit = Number(this.env.GRID_PER_MINUTE) || GRID_PER_MINUTE;
    const calls = this.gridCalls[riot ? "r" : "g"];
    const cutoff = Date.now() - 60_000;
    while (calls.length && calls[0] <= cutoff) calls.shift();
    if (calls.length >= limit) return false;
    calls.push(Date.now());
    if (!riot) this.notePeak(calls.length);
    return true;
  }
  // Seconds until the next GRID / Riot call would be allowed again (at least 1).
  gridWait(riot) {
    const calls = this.gridCalls[riot ? "r" : "g"];
    return calls.length ? Math.max(1, Math.ceil((calls[0] + 60_000 - Date.now()) / 1000)) : 1;
  }
  // The most GRID calls seen inside any one minute today. Kept so the dashboard can show it; it survives a restart.
  peakGet() {
    if (!this.gridPeak) {
      try { this.gridPeak = JSON.parse(this.persisted("gridpeak", 0) ?? "null"); } catch { this.gridPeak = null; }
      this.gridPeak ??= { day: dayKey(), n: 0 };
    }
    if (this.gridPeak.day !== dayKey()) this.gridPeak = { day: dayKey(), n: 0 };
    return this.gridPeak;
  }
  notePeak(n) {
    const p = this.peakGet();
    if (n > p.n) { p.n = n; this.gridPeakDirty = true; this.maybeFlush(); }
    const hour = hourKey();
    if (this.hourPeak.hour !== hour) this.hourPeak = { hour, n: 0 };
    if (n > this.hourPeak.n) { this.hourPeak.n = n; this.hourPeakDirty = true; this.maybeFlush(); }
  }

  // GRID calls in the last 60 seconds, the budget for them, and today's busiest minute.
  gridMinute() {
    const calls = this.gridCalls.g;
    const cutoff = Date.now() - 60_000;
    while (calls.length && calls[0] <= cutoff) calls.shift();
    return { lastMinute: calls.length, perMinute: Number(this.env.GRID_PER_MINUTE) || GRID_PER_MINUTE, peakToday: this.peakGet().n };
  }

  // ---- admin lockout: a few wrong tokens from one visitor and they are locked out for a while ----
  // h is a hash of the visitor's address (the address itself is never stored).
  adminGate(h) {
    const row = this.sql.exec("SELECT until FROM admin_fail WHERE h = ?", h).toArray()[0];
    const left = row ? row.until - Date.now() : 0;
    return left > 0 ? { locked: true, retry: Math.ceil(left / 1000), hadFails: true } : { locked: false, retry: 0, hadFails: !!row };
  }

  adminFailed(h) {
    const now = Date.now();
    const row = this.sql.exec("SELECT n, first, until FROM admin_fail WHERE h = ?", h).toArray()[0];
    let n = 1, first = now;
    if (row && now - row.first < ADMIN_FAIL_WINDOW_MS) { n = row.n + 1; first = row.first; }
    const lock = n >= ADMIN_FAILS;
    this.sql.exec("INSERT OR REPLACE INTO admin_fail (h, n, first, until) VALUES (?, ?, ?, ?)", h, lock ? 0 : n, first, lock ? now + ADMIN_LOCK_MS : 0);
    this.sql.exec("DELETE FROM admin_fail WHERE until < ? AND first < ?", now, now - ADMIN_FAIL_WINDOW_MS);
    this.add("admin_failed");
    if (lock) this.add("admin_locked");
    this.maybeFlush();
    return { locked: lock, retry: lock ? Math.ceil(ADMIN_LOCK_MS / 1000) : 0 };
  }

  adminOk(h) { this.sql.exec("DELETE FROM admin_fail WHERE h = ?", h); }

  async gridFetch(key, upstream, apiKey, body) {
    let res;
    try {
      res = await fetch(upstream, { method: "POST", headers: { "Content-Type": "application/json", "x-api-key": apiKey }, body });
    } catch {
      return { status: 502, text: "Upstream request failed", failed: true };
    }
    const text = await res.text();
    // Cache by how often the data can change. GraphQL errors arrive as HTTP 200, so never keep those.
    let ttl = 0;
    if (res.ok) {
      let json = null;
      try { json = JSON.parse(text); } catch { /* not JSON: don't keep */ }
      if (json && !json.errors) ttl = ttlFor(body, json);
    }
    if (ttl) {
      this.grid.delete(key);
      this.grid.set(key, { status: res.status, text, exp: Date.now() + ttl * 1000 });
      if (this.grid.size > GRID_CACHE_MAX) {
        const t = Date.now();
        for (const [k, v] of this.grid) if (v.exp + GRID_STALE_MS < t) this.grid.delete(k);
        while (this.grid.size > GRID_CACHE_MAX) this.grid.delete(this.grid.keys().next().value);
      }
    }
    return { status: res.status, text, failed: !ttl };
  }

  // A shared, time-limited copy of one list. fetchRows(text) -> body string.
  async ciList(key, path, ttlMs, staleMs, toBody) {
    const have = this.ci[key];
    if (have && Date.now() - have.at < ttlMs) { this.add("cache_hits"); return { status: 200, body: have.body }; }
    return this.shared("ci:" + key, async () => {
      const r = await this.ciGet(path);
      const old = this.ci[key];
      if (!r.ok) {
        return old && Date.now() - old.at < staleMs
          ? { status: 200, body: old.body, note: "stale" }
          : { status: r.status, body: JSON.stringify({ error: r.error }) };
      }
      let body;
      try { body = toBody(r.text); } catch { return { status: 502, body: JSON.stringify({ error: "Cito sent something unexpected" }) }; }
      this.ci[key] = { at: Date.now(), body };
      return { status: 200, body };
    });
  }

  // game: "cs2" | "valorant". One shared copy, refreshed at most every CITO_CACHE_SECONDS.
  citoLive(game) {
    const ttl = (Number(this.env.CITO_CACHE_SECONDS) || CITO_DEFAULT_CACHE_SECONDS) * 1000;
    return game === "cs2"
      ? this.ciList("cs2live", "/cs2/live", ttl, STALE_MAX_MS, (t) => JSON.stringify(trimCs2Live(citoRows(JSON.parse(t)))))
      : this.ciList("vallive", "/valorant/matches/live?limit=50", ttl, STALE_MAX_MS, (t) => JSON.stringify(trimValLive(citoRows(JSON.parse(t)))));
  }

  // kind: "cs2past" | "cs2maps" (id) | "valpast" | "valupcoming" | "valmatch" (id). Returns { status, body, note? }.
  async citoData(kind, id) {
    if (kind === "cs2past") {
      return this.ciList("cs2past", "/cs2/matches/past?days=3&limit=200", CITO_LIST_CACHE_MS, CITO_LIST_STALE_MS,
        (t) => JSON.stringify(trimCs2Past(citoRows(JSON.parse(t)))));
    }
    if (kind === "valupcoming") {
      // Scheduled Valorant matches, soonest first. The list is long, so the page keeps only the next few days.
      return this.ciList("valupcoming", "/valorant/matches/upcoming?limit=50", CITO_UPCOMING_CACHE_MS, CITO_LIST_STALE_MS,
        (t) => JSON.stringify(trimValLive(citoRows(JSON.parse(t)))));
    }
    if (kind === "valpast") {
      // One call returns finished matches with their player lines. The lines are kept per match;
      // the list handed to the browser leaves them out.
      return this.ciList("valpast", "/valorant/matches/past?days=3&limit=100", CITO_LIST_CACHE_MS, CITO_LIST_STALE_MS, (t) => {
        const rows = citoRows(JSON.parse(t));
        for (const m of rows) if (valMatchIsFinal(m)) this.keep("valm:" + m.id, JSON.stringify(trimValMatch(m)));
        return JSON.stringify(trimValLive(rows));
      });
    }
    if (kind === "valmatch") {
      const have = this.persisted("valm:" + id, 0);
      if (have) { this.add("cache_hits"); return { status: 200, body: have }; }
      return { status: 404, body: JSON.stringify({ error: "No finished stats kept for that match yet" }) };
    }
    // cs2maps: a match's maps with their player lines. A finished match is kept for good once every map
    // has its player lines. A match still being played is shared for a minute instead, so a map that has
    // just ended can be filled from Cito's own stats without waiting for the whole match to finish.
    const key = "csm:" + id;
    let have = this.persisted(key, 0);
    // An older version kept a list while its match was still live; a copy with a map not finished is not final.
    if (have) { try { if (!JSON.parse(have).every((m) => m.status === "completed")) have = null; } catch { have = null; } }
    if (have) { this.add("cache_hits"); return { status: 200, body: have }; }
    const live = this.ci[key];
    if (live && Date.now() - live.at < CITO_LIVE_MAPS_MS) { this.add("cache_hits"); return { status: 200, body: live.body }; }
    return this.shared("ci:" + key, async () => {
      const r = await this.ciGet(`/cs2/matches/${id}/maps`);
      if (!r.ok) return { status: r.status, body: JSON.stringify({ error: r.error }) };
      const maps = trimCs2Maps(citoRows(JSON.parse(r.text)));
      const body = JSON.stringify(maps);
      // Ready = at least one finished map, and every finished map has its player lines.
      const played = maps.filter((m) => m.status === "completed");
      if (!played.length || !played.every((m) => m.players.length >= 8)) return { status: 202, body, note: "incomplete" };
      if (maps.every((m) => m.status === "completed")) this.keep(key, body); // nothing live or upcoming is left: final
      else this.ci[key] = { at: Date.now(), body };
      return { status: 200, body };
    });
  }

  // ---- Cito webhooks ----

  // The last HOOK_LOG_MAX verified deliveries, newest first, for the dashboard. Kept in SQLite so it
  // survives the object being evicted.
  hookLogGet() {
    if (!this.hookLog) {
      try { this.hookLog = JSON.parse(this.persisted("hooklog", 0) ?? "[]"); } catch { this.hookLog = []; }
    }
    return this.hookLog;
  }

  hookLogAdd(type, match, round, outcome) {
    const log = this.hookLogGet();
    log.unshift({ t: Date.now(), type, match, round: round ?? null, outcome });
    if (log.length > HOOK_LOG_MAX) log.length = HOOK_LOG_MAX;
    this.keep("hooklog", JSON.stringify(log));
  }

  // ---- Cito live webhook (test): logs the round-level events, makes no Cito calls ----

  lhGet() {
    if (!this.lh) {
      try { this.lh = JSON.parse(this.persisted("livehook", 0) ?? "null"); } catch { this.lh = null; }
      this.lh ??= { since: Date.now(), log: [], counts: {}, samples: {} };
    }
    return this.lh;
  }

  // One verified delivery: when it arrived, how long after the event it happened, the few fields that matter
  // for a round timer, and the first and latest payload of each event type (cut short) to see their shape.
  async citoLiveHook(ev) {
    const lh = this.lhGet();
    const raw = String(ev.event_type ?? ev.event ?? "");
    let type = /^[a-z0-9_.]{1,40}$/.test(raw) ? raw : "unknown";
    if (!(type in lh.counts) && Object.keys(lh.counts).length >= LIVE_HOOK_TYPES_MAX) type = "other";
    const d = ev.data?.data ?? ev.data ?? {};
    const now = Date.now();
    const eventAt = Date.parse(d.timestamp ?? "");
    const sentAt = Date.parse(ev.timestamp ?? "");
    const info = {};
    for (const k of ["round_number", "current_round", "round_time_seconds", "bomb_planted", "site", "score", "winner", "reason", "map", "current_map"]) {
      if (d[k] !== undefined) info[k] = d[k];
    }
    lh.log.unshift({
      t: now, type, match: String(ev.match_id ?? ev.data?.matchId ?? "").slice(0, 40),
      lag: Number.isFinite(eventAt) ? now - eventAt : null, // from the event itself to this Worker
      sent: Number.isFinite(sentAt) ? now - sentAt : null, // from Cito sending it to this Worker
      info: JSON.stringify(info).slice(0, 240),
    });
    if (lh.log.length > LIVE_HOOK_LOG_MAX) lh.log.length = LIVE_HOOK_LOG_MAX;
    lh.counts[type] = (lh.counts[type] ?? 0) + 1;
    const body = JSON.stringify(ev).slice(0, LIVE_HOOK_SAMPLE_MAX);
    const smp = (lh.samples[type] ??= { first: { at: now, body } });
    smp.last = { at: now, body };
    this.lhDirty = true;
    this.add("live_hooks");
    this.maybeFlush();
  }

  snapshotFor(matchId) {
    const raw = this.persisted("snap:" + matchId, 0);
    return raw ? JSON.parse(raw) : { maps: {} };
  }

  // Read the match's live scoreboard once and store it as that map's snapshot. Returns the stored
  // entry, or null when Cito has no live scoreboard for the match (not live, or over).
  async takeSnapshot(matchId, mapNumber, expectedRounds, final) {
    const r = await this.ciGet(`/cs2/live/${matchId}/scoreboard`);
    if (!r.ok) return null;
    let sb;
    try { sb = trimScoreboard(JSON.parse(r.text)?.data ?? {}); } catch { return null; }
    if (!sb.n || !sb.players.length) return null;
    if (mapNumber && sb.n !== mapNumber) return null; // the scoreboard already moved on to the next map
    const snap = this.snapshotFor(matchId);
    const old = snap.maps[sb.n];
    if (old?.final && old.exact) return old; // a complete snapshot is never replaced
    snap.maps[sb.n] = {
      ...sb, final: !!final, expected: expectedRounds ?? null, at: Date.now(),
      exact: expectedRounds != null && sb.rounds >= expectedRounds, // covers every round of the finished map
    };
    this.keep("snap:" + matchId, JSON.stringify(snap));
    return snap.maps[sb.n];
  }

  // A verified webhook delivery. Round events only trigger a read; the webhook itself carries no
  // player stats. Everything here is best effort: a missed read leaves GRID / Cito's own data to fill in.
  async citoHook(ev) {
    const raw = String(ev.event_type ?? ev.event ?? "");
    const type = /^[a-z0-9_.]{1,40}$/.test(raw) ? raw : "unknown";
    const matchId = ev.match_id ?? ev.data?.matchId;
    if (!/^cs2-match-\d{1,10}$/.test(matchId ?? "")) return;
    if (ev.id) {
      if (this.hookSeen.includes(ev.id)) { this.add("hook_dupes"); this.maybeFlush(); return; }
      this.hookSeen.push(ev.id);
      if (this.hookSeen.length > HOOK_SEEN_MAX) this.hookSeen.shift();
    }
    this.add("cito_webhooks");
    this.add(type === "cs2.round.ended" ? "hook_round" : type === "cs2.map.completed" ? "hook_map" : type === "cs2.match.completed" ? "hook_match" : "hook_other");
    this.maybeFlush();
    let round = null;
    let outcome = "ignored";
    if (type === "cs2.round.ended") {
      round = num(ev.data?.data?.round_number ?? ev.data?.round_number);
      // Cito's event score trails by a round, so 12 here means the map can end on this round.
      const sc = ev.data?.data?.score ?? ev.data?.score;
      const endgame = Math.max(num(sc?.team1) ?? 0, num(sc?.team2) ?? 0) >= 12;
      if (round == null || round % SNAP_EVERY_ROUNDS === 0 || endgame) {
        if (endgame) await sleep(SNAP_ENDGAME_DELAY_MS);
        const got = await this.takeSnapshot(matchId, null, null, false);
        this.add(got ? "snap_round" : "snap_missed");
        outcome = got ? (round != null && round % SNAP_EVERY_ROUNDS !== 0 ? "endgame read saved" : "scoreboard read and saved") : "no live scoreboard";
      } else {
        outcome = "no read (every 4th round)";
      }
    } else if (type === "cs2.map.completed") {
      const d = ev.data ?? {};
      const mapNumber = num(d.mapNumber);
      round = (num(d.team1Score) ?? 0) + (num(d.team2Score) ?? 0) || null; // rounds played on the map
      const expected = round ?? 0;
      await sleep(SNAP_FINAL_DELAY_MS);
      const got = await this.takeSnapshot(matchId, mapNumber, expected || null, true);
      if (got) {
        const exact = got.final && got.exact;
        this.add(exact ? "snap_final_exact" : "snap_final_short");
        outcome = exact ? `final stats saved (${got.rounds}/${expected} rounds)` : `final read short (${got.rounds}/${expected} rounds)`;
      } else {
        // No live scoreboard any more: close the map with whatever the insurance reads saved.
        let closed = false;
        if (mapNumber) {
          const snap = this.snapshotFor(matchId);
          const m = snap.maps[mapNumber];
          if (m && !m.final) {
            m.final = true; m.expected = expected || null; m.exact = expected > 0 && m.rounds >= expected;
            this.keep("snap:" + matchId, JSON.stringify(snap));
            closed = m.exact;
            outcome = m.exact ? "closed from round reads (all rounds)" : `closed from round reads, short (${m.rounds}/${expected})`;
          } else if (m?.final) {
            closed = m.exact;
            outcome = m.exact ? "already complete" : "already closed, short";
          }
        }
        if (!outcome || outcome === "ignored") outcome = "no live scoreboard, nothing saved";
        this.add(closed ? "snap_final_exact" : "snap_missed");
      }
    } else if (type === "cs2.match.completed") {
      const snap = this.snapshotFor(matchId);
      let changed = 0;
      for (const m of Object.values(snap.maps)) if (!m.final) { m.final = true; changed++; }
      if (changed) this.keep("snap:" + matchId, JSON.stringify(snap));
      outcome = changed ? `closed ${changed} open map${changed > 1 ? "s" : ""}` : "nothing open";
    }
    this.hookLogAdd(type, matchId, round, outcome);
  }

  // The snapshots of one match, for the site: only maps that are closed and cover every round.
  citoSnapshot(matchId) {
    const snap = this.snapshotFor(matchId);
    const maps = Object.values(snap.maps).filter((m) => m.final && m.exact).map((m) => ({
      n: m.n, name: m.name, status: "completed", rounds: m.rounds, scores: Object.fromEntries(m.teams.map((t) => [t.id, t.mapScore])),
      players: m.players.map(({ rp, ...p }) => p),
    }));
    return { status: maps.length ? 200 : 404, body: JSON.stringify(maps) };
  }

  // ---- dashboard data ----

  // The most recently saved CS2 end-of-map snapshots, per match, for the dashboard.
  recentSnapshots() {
    const out = [];
    for (const r of this.sql.exec("SELECT key, body FROM od_cache WHERE key LIKE 'snap:%' ORDER BY at DESC LIMIT 8")) {
      try {
        const snap = JSON.parse(r.body);
        out.push({
          match: r.key.slice(5),
          maps: Object.values(snap.maps).map((m) => ({ n: m.n, name: m.name, rounds: m.rounds, expected: m.expected, final: !!m.final, exact: !!m.exact, at: m.at })).sort((a, b) => a.n - b.n),
        });
      } catch { /* skip a damaged row */ }
    }
    return out;
  }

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
      grid: this.gridMinute(),
      openDota: {
        usedToday: this.usedToday(),
        dailyCap: Number(this.env.OPENDOTA_DAILY_CAP) || DEFAULT_DAILY_CAP,
        cacheSeconds: Number(this.env.OPENDOTA_CACHE_SECONDS) || DEFAULT_CACHE_SECONDS,
        keySet: !!this.env.OPENDOTA_API_KEY,
      },
      cito: {
        usedToday: this.citoUsedToday(),
        dailyCap: Number(this.env.CITO_DAILY_CAP) || CITO_DEFAULT_CAP,
        cacheSeconds: Number(this.env.CITO_CACHE_SECONDS) || CITO_DEFAULT_CACHE_SECONDS,
        keySet: !!this.env.CITO_API_KEY,
        hooks: this.hookLogGet().slice(0, 40),
        snapshots: this.recentSnapshots(),
        liveHooks: this.lhGet(),
      },
    };
  }
}
