// OpenDota overlay for Dota 2. GRID stays the base; OpenDota's live feed (through our Worker)
// only supplies what it has earlier: team kills, the in-game clock, map start and map end.
// Everything else (players, series score, winners, drafts) stays GRID-only. Nothing here ever
// replaces a map GRID has already finished, and any problem leaves the GRID data untouched.
(function () {
  var KEY = "odOverlay";
  var POLL_MS = 10000; // same as the Worker's shared copy (OPENDOTA_CACHE_SECONDS); GRID's boxscore keeps its own, slower timer
  var END_CHECKS = 3; // a map ends only after this many polls in a row say so (about 30s)
  var MAX_AGE_COMP = 90; // seconds of feed-row age to add to the clock, at most

  var on = true;
  // The on/off toggle exists only on the dev Worker (config.js sets ENV there); everywhere else the overlay is always on.
  var dev = !!(window.CONFIG && window.CONFIG.ENV === "dev");
  if (dev) { try { on = localStorage.getItem(KEY) !== "0"; } catch (e) { /* storage may be blocked */ } }

  var feed = [];
  var feedAt = 0;
  var stale = false;
  var failure = ""; // why the last poll failed, if it did (status line only)
  var perSeries = new Map(); // series id -> { idx: Map(match_id -> map number), seen: Map(match_id -> counters), ended: Map(match_id -> time), last: Map(match_id -> last feed row) }

  var api = {
    want: function () { return false; }, // set by the page: is anything on screen worth polling for?
    onChange: function () {}, // set by the page: re-render after new data
    get on() { return on; },
    helpers: { norm: function (n) { return norm(n); }, exact: function (a, b) { return exact(a, b); }, loose: function (a, b) { return loose(a, b); }, sides: function (n, r, d) { return sides(n, r, d); }, oneSide: function (n, r, d) { return oneSide(n, r, d); } },
    set: function (v) {
      on = !!v;
      try { localStorage.setItem(KEY, on ? "1" : "0"); } catch (e) { /* ignore */ }
    },
    // Changes only when something the overlay shows changes (kills, ended maps), not every poll.
    sig: function () {
      var ended = 0;
      perSeries.forEach(function (s) { ended += s.ended.size; });
      return feed.map(function (g) { return [g.match_id, g.radiant_score, g.dire_score, g.deactivate_time > 0 ? 1 : 0, g.game_time > 0 ? 1 : 0].join(":"); }).join("|") + "#" + ended + (stale ? "s" : "") + (failure ? "f" : "") + (feedAt ? "k" : "");
    },
  };

  var rawNorm = function (n) { return String(n == null ? "" : n).toLowerCase().replace(/[^a-z0-9]/g, ""); };
  var aliasOf = {}; // normalised spelling -> the first spelling of its row in aliases.js
  (window.TEAM_ALIASES || []).forEach(function (row) { row.forEach(function (n) { aliasOf[rawNorm(n)] = rawNorm(row[0]); }); });
  var norm = function (n) { var r = rawNorm(n); return aliasOf[r] || r; };
  var exact = function (a, b) { a = norm(a); b = norm(b); return !!a && a === b; };
  var loose = function (a, b) { a = norm(a); b = norm(b); return !!a && !!b && (a === b || a.indexOf(b) >= 0 || b.indexOf(a) >= 0); };

  // Which side of an OpenDota game (radiant / dire) is each of GRID's two teams on? A team that
  // matches by name picks its side; when only one team matches, the other is simply the other side.
  // Returns null when neither matches or both land on the same side.
  var sideOne = function (name, rad, dire) {
    if (exact(name, rad)) return "radiant";
    if (exact(name, dire)) return "dire";
    var lr = loose(name, rad), ld = loose(name, dire);
    return lr && !ld ? "radiant" : ld && !lr ? "dire" : null;
  };
  var sides = function (names, rad, dire) {
    var a = sideOne(names[0], rad, dire), b = sideOne(names[1], rad, dire);
    var other = function (s) { return s === "radiant" ? "dire" : "radiant"; };
    if (a && !b) b = other(a);
    else if (b && !a) a = other(b);
    return a && b && a !== b ? [a, b] : null;
  };
  // "LVL UP" is "Level UP" with letters dropped: the shorter name's letters appear, in order, in the
  // longer one, starting with the same letter ("NAVI" / "Natus Vincere" too). A different team's name won't.
  var abbrev = function (a, b) {
    a = norm(a); b = norm(b);
    if (!a || !b || a === b) return false;
    var s = a.length <= b.length ? a : b, l = s === a ? b : a;
    if (s.length < 3 || s.charAt(0) !== l.charAt(0)) return false;
    var i = 0;
    for (var j = 0; j < l.length && i < s.length; j++) if (l.charAt(j) === s.charAt(i)) i++;
    return i === s.length;
  };
  // One of GRID's teams matches an OpenDota side exactly and the other is an abbreviation-style
  // spelling of the opposite side ("LVL UP" / "Level UP"). Only trusted together with a unique
  // series and a matching time, never on its own.
  var oneSide = function (names, rad, dire) {
    for (var i = 0; i < 2; i++) {
      var me = names[i], other = names[1 - i];
      if (exact(me, rad) && abbrev(other, dire)) return true;
      if (exact(me, dire) && abbrev(other, rad)) return true;
    }
    return false;
  };

  function stateFor(id) {
    var s = perSeries.get(id);
    if (!s) { s = { idx: new Map(), seen: new Map(), ended: new Map(), last: new Map() }; perSeries.set(id, s); }
    return s;
  }

  function seriesNames(series, st) {
    var fromSeries = (series.teams || []).map(function (t) { return t.baseInfo && t.baseInfo.name; }).filter(Boolean);
    return fromSeries.length === 2 ? fromSeries : (st && st.teams || []).map(function (t) { return t.name; }).filter(Boolean);
  }

  // Live OpenDota games that belong to this series, oldest first. Exact team names win. A loose
  // (substring) match is only accepted when every candidate has the same two team names, so
  // "Team Spirit" can never grab a "Team Spirit Academy" game. Anything unclear matches nothing.
  function gamesFor(series, st) {
    var names = seriesNames(series, st);
    if (names.length !== 2) return [];
    var due = Date.parse(series.startTimeScheduled);
    var ok = feed.filter(function (g) {
      if (!g.league_id) return false;
      if (due && g.activate_time && g.activate_time * 1000 < due - 3 * 3600e3) return false; // an earlier series
      return true;
    });
    var pair = function (g, eq) {
      return (eq(g.team_name_radiant, names[0]) && eq(g.team_name_dire, names[1])) || (eq(g.team_name_radiant, names[1]) && eq(g.team_name_dire, names[0]));
    };
    var hit = ok.filter(function (g) { return pair(g, exact); });
    if (!hit.length) {
      hit = ok.filter(function (g) { return pair(g, loose); });
      var keys = {};
      hit.forEach(function (g) { keys[[norm(g.team_name_radiant), norm(g.team_name_dire)].sort().join("|")] = 1; });
      if (Object.keys(keys).length > 1) return [];
    }
    if (!hit.length) {
      // One team matches and the other is spelled differently. Accept only when a single live
      // pairing involves that team and the game started near the series' scheduled time.
      var cand = ok.filter(function (g) { return oneSide(names, g.team_name_radiant, g.team_name_dire) && (!due || !g.activate_time || g.activate_time * 1000 < due + 8 * 3600e3); });
      var pairs = {};
      cand.forEach(function (g) { pairs[[norm(g.team_name_radiant), norm(g.team_name_dire)].sort().join("|")] = 1; });
      if (Object.keys(pairs).length !== 1) return [];
      hit = cand;
    }
    return hit.sort(function (a, b) { return Number(a.match_id) - Number(b.match_id); });
  }

  // Which map of the series is each OpenDota game? Games arrive in match_id order, so a new game
  // after one we already numbered is the next map. The first time we see a series we have no
  // history: start from GRID's count of finished maps, and if GRID's open map has a clock that is
  // far ahead of OpenDota's newest game, OpenDota has already moved on to the following map.
  // A game that is already over the first time we see it was played before we started watching
  // (the feed keeps finished games for over an hour), so it is not numbered as a new map. The one
  // exception: GRID still has a started, unfinished map and the game ended recently with at least
  // as many kills as GRID shows, which is GRID simply running behind.
  function assign(s, st, games) {
    var over = function (g) { return g.deactivate_time > 0; };
    var fresh = games.filter(function (g) { return !s.idx.has(g.match_id); });
    if (!fresh.length) return;
    if (s.idx.size) {
      var next = Math.max.apply(null, Array.from(s.idx.values())) + 1;
      fresh.filter(function (g) { return !over(g); }).forEach(function (g) { s.idx.set(g.match_id, next++); });
      return;
    }
    var gg = (st && st.games) || [];
    var finished = gg.filter(function (g) { return g.finished; }).length;
    var open = gg[finished];
    var gridKills = open ? (open.teams || []).reduce(function (n, t) { return n + (typeof t.kills === "number" ? t.kills : typeof t.score === "number" ? t.score : 0); }, 0) : 0;
    var cands = fresh.filter(function (g) { return !over(g); });
    if (!cands.length) {
      var recent = fresh.filter(function (g) {
        return g.last_update_time && Date.now() / 1000 - g.last_update_time <= 20 * 60 && (g.radiant_score || 0) + (g.dire_score || 0) >= gridKills;
      });
      if (!(open && open.started && !open.finished) || !recent.length) return;
      s.idx.set(recent[recent.length - 1].match_id, finished + 1);
      return;
    }
    var last = finished + 1;
    var newest = cands[cands.length - 1];
    var ahead = false;
    if (open && open.started) {
      if (open.clock && typeof open.clock.currentSeconds === "number" && newest.game_time < open.clock.currentSeconds - 60) ahead = true;
      if ((newest.radiant_score || 0) + (newest.dire_score || 0) < gridKills) ahead = true; // kills only go up
    }
    if (ahead) last += 1;
    cands.forEach(function (g, i) { s.idx.set(g.match_id, Math.max(1, last - (cands.length - 1 - i))); });
  }

  // Counts consecutive polls saying a map is over: either the game is flagged ended or it has
  // left the feed after being seen live. Sticky once reached.
  function trackEnds(fetched) {
    perSeries.forEach(function (s) {
      var live = new Map();
      feed.forEach(function (g) { live.set(g.match_id, g); });
      s.idx.forEach(function (n, id) {
        if (s.ended.has(id)) return;
        var rec = s.seen.get(id) || { over: 0, wasLive: false };
        var g = live.get(id);
        if (g && g.game_time > 0 && !(g.deactivate_time > 0)) rec.wasLive = true;
        var over = g ? g.deactivate_time > 0 : rec.wasLive;
        if (fetched && !stale) rec.over = over ? rec.over + 1 : 0;
        s.seen.set(id, rec);
        // When the map really ended: a finished game's row last updates as it ends (its deactivate
        // time comes much later), so that is the clock the fallback waits on.
        var row = g || s.last.get(id);
        if (rec.over >= END_CHECKS) s.ended.set(id, row && row.last_update_time ? Math.min(row.last_update_time * 1000, Date.now()) : Date.now());
      });
    });
  }

  // Returns the series state with OpenDota's numbers laid over it, or the same object when
  // there is nothing to add. Never mutates the state it is given.
  api.apply = function (series, st) {
    if (!on || !st || st.finished || !feed.length && !perSeries.has(series.id)) return st;
    var games = gamesFor(series, st);
    var s = stateFor(series.id);
    if (!games.length && !s.last.size) return st;
    assign(s, st, games);
    // A game that has left the feed keeps its last row, so a map OpenDota ended stays ended.
    games.forEach(function (g) {
      s.last.set(g.match_id, g);
      var rec = s.seen.get(g.match_id) || { over: 0, wasLive: false };
      if (g.game_time > 0 && !(g.deactivate_time > 0)) rec.wasLive = true;
      s.seen.set(g.match_id, rec);
    });
    games = Array.from(s.last.values()).filter(function (g) { return s.idx.has(g.match_id); }).sort(function (a, b) { return Number(a.match_id) - Number(b.match_id); });
    var out = Object.assign({}, st, { games: (st.games || []).slice() });
    var changed = false;
    games.forEach(function (g) {
      var n = s.idx.get(g.match_id);
      var i = n - 1;
      var base = out.games[i];
      if (base && base.finished) return; // GRID has it: GRID wins
      if (i > out.games.length) return; // would leave a gap; not sure which map this is
      var ended = s.ended.has(g.match_id);
      if (!base && !(g.game_time > 0)) return; // a map still in its draft is not a map yet
      var age = g.last_update_time ? Math.min(Math.max(Date.now() / 1000 - g.last_update_time, 0), MAX_AGE_COMP) : 0;
      var teamList = (base && base.teams) || seriesNames(series, st).map(function (nm) { return { name: nm, players: [] }; });
      var sd = sides(teamList.map(function (t) { return t.name; }), g.team_name_radiant, g.team_name_dire);
      if (teamList.length !== 2 || !sd) return; // can't tell which team is which: leave it to GRID
      var teams = teamList.map(function (t, ti) {
        var side = sd[ti];
        var kills = side === "radiant" ? g.radiant_score : g.dire_score;
        var cur = typeof t.kills === "number" ? t.kills : typeof t.score === "number" ? t.score : 0;
        var v = Math.max(cur, kills || 0); // kills only go up, so never show fewer than GRID has
        return Object.assign({}, t, { score: v, kills: v });
      });
      var next = Object.assign({}, base || { id: "od-" + g.match_id, map: null }, {
        started: base && base.started || g.game_time > 0,
        finished: ended,
        teams: teams,
        clock: { currentSeconds: g.game_time + (ended ? 0 : age), ticking: !ended, ticksBackwards: false },
        od: { ended: ended, at: g.last_update_time ? g.last_update_time * 1000 : feedAt, stale: stale, noGridStats: !base, matchId: g.match_id, endedAt: ended ? s.ended.get(g.match_id) : null },
      });
      out.games[i] = next;
      changed = true;
    });
    if (!changed) return st;
    var lastN = 0;
    games.forEach(function (g) { lastN = Math.max(lastN, s.idx.get(g.match_id) || 0); });
    for (var j = 0; j < lastN - 1 && j < out.games.length; j++) {
      var eg = out.games[j];
      if (eg && eg.started && !eg.finished) out.games[j] = Object.assign({}, eg, { finished: true, clock: eg.clock && { currentSeconds: eg.clock.currentSeconds, ticking: false, ticksBackwards: false }, od: { ended: true, at: feedAt, stale: stale } });
    }
    if (!out.started && out.games.some(function (g) { return g.started; })) out.started = true;
    out.od = { at: feedAt };
    return out;
  };

  // The latest OpenDota row of each map of a series the feed has shown: [{ n, g }]. Its players carry account ids and heroes.
  api.liveRows = function (seriesId) {
    var s = perSeries.get(seriesId), out = [];
    if (s) s.last.forEach(function (g, id) { if (s.idx.has(id)) out.push({ n: s.idx.get(id), g: g }); });
    return out;
  };

  // Maps this series has had OpenDota end while we watched: [{ n, matchId, endedAt }].
  api.knownMatches = function (seriesId) {
    var s = perSeries.get(seriesId), out = [];
    if (s) s.ended.forEach(function (at, id) { if (s.idx.has(id)) out.push({ n: s.idx.get(id), matchId: id, endedAt: at }); });
    return out;
  };

  api.poll = async function () {
    if (!on || document.hidden || !api.want()) return;
    var before = api.sig();
    var fetched = false;
    try {
      var res = await fetch(window.CONFIG.WORKER_URL + "/opendota/live");
      if (!res.ok) throw new Error("OpenDota route " + res.status);
      var rows = await res.json();
      if (!Array.isArray(rows)) throw new Error("unexpected OpenDota response");
      stale = res.headers.get("X-Data-Note") === "stale";
      failure = "";
      feed = rows;
      feedAt = Date.now();
      fetched = true;
    } catch (e) {
      // Any failure: keep the last copy and let GRID carry on.
      var was = failure;
      failure = String(e && e.message || e);
      if (!was) api.onChange(); // TEMP status line only
      return;
    }
    // Series already numbered need to see the new feed before their ends are counted.
    trackEnds(fetched);
    if (api.sig() !== before) api.onChange();
  };

  // TEMPORARY (remove at launch, with the status line in app.js): says whether OpenDota is
  // covering this series right now, so the toggle never looks like it silently did nothing.
  api.status = function (series, st) {
    if (!on) return "OpenDota is off, showing GRID only";
    if (failure && !feedAt) return "OpenDota can't be reached (" + failure + "), showing GRID only";
    if (!feedAt) return "OpenDota: waiting for the first check";
    var games = gamesFor(series, st);
    var live = games.filter(function (g) { return g.game_time > 0 && !(g.deactivate_time > 0); });
    var note = failure ? " (last check failed, using a saved copy)" : stale ? " (saved copy)" : "";
    if (live.length) {
      var s = perSeries.get(series.id);
      var n = s && s.idx.get(live[live.length - 1].match_id);
      return "OpenDota: live" + (n ? ", Map " + n : "") + note;
    }
    if (games.length) return "OpenDota: found this match, between maps or in the draft" + note;
    return "OpenDota: no live game found for this match, showing GRID only" + note;
  };

  api.start = function () {
    api.poll();
    setInterval(api.poll, POLL_MS);
  };

  window.ODOverlay = api;
})();
