// Cito for CS2 and Valorant, through our Worker. GRID stays the base and always wins what it has.
//  1. CS2: the live round number, round timer and map score for a map GRID shows in progress
//     (Cito is closer to real time). Marked with a "Cito" label.
//  2. CS2 and Valorant: a finished map GRID sent only zeros for gets its player stats from Cito.
//     GRID's own numbers replace them the moment they appear.
//  3. Valorant: matches GRID doesn't list at all are added to the Valorant list from Cito, with
//     live scores and, once finished, player stats. They are labelled "Cito" everywhere.
//  4. CS2: a match GRID lists but has no data for (no state at all, or never started) that Cito shows as completed
//     gets its score, maps and player stats from Cito, and moves to Finished. Labelled "Cito". GRID's own data
//     replaces it the moment GRID has any.
// Nothing here changes the GRID data it is given (copies only), and any problem (Worker not
// updated, Cito down, names that don't clearly match) leaves GRID's data as it is.
(function () {
  var H = window.ODOverlay.helpers;
  var WORKER = window.CONFIG.WORKER_URL;
  var POLL_MS = 15000; // same as the Worker's shared copy
  var FRESH_MS = 90e3; // a live feed older than this is ignored
  var PAST_REFRESH_MS = 120e3; // recent-match lists, same as the Worker's copy
  var UPCOMING_REFRESH_MS = 300e3; // the schedule changes slowly
  var UPCOMING_DAYS = 3; // upcoming matches are shown this far ahead
  var RETRY_MS = 120e3; // a map Cito hasn't finished processing is asked for again after this
  var SNAP_RETRY_MS = 60e3; // saved end-of-map snapshots are asked for again after this
  var LIVE_MAPS_MS = 60e3; // a live match's map list is asked for again after this (the Worker shares one copy for the same time)
  var TIME_WINDOW = 12 * 3600e3; // a Cito match and a GRID series must start within this of each other
  var WEAK_WINDOW = 3 * 3600e3; // ...within this when the names only loosely match
  var MAX_KEPT = 60;
  var K_MAPS = "citoMaps.v1", K_VAL = "citoVal.v1";

  function load(key) { try { return JSON.parse(localStorage.getItem(key)) || {}; } catch (e) { return {}; } }
  function save(key, v) { try { localStorage.setItem(key, JSON.stringify(v)); } catch (e) { /* full or blocked */ } }
  function trimKept(o) { var ids = Object.keys(o); while (ids.length > MAX_KEPT) delete o[ids.shift()]; }

  var mapsKept = load(K_MAPS); // cs2 match id -> trimmed maps (complete only)
  var valKept = load(K_VAL); // valorant match id -> trimmed match with player lines (complete only)
  var mapsLive = {}; // cs2 match id -> maps of a match still being played (kept in memory only; the maps that have ended are final)
  var snapKept = {}; // cs2 match id -> end-of-map snapshots from the Worker (kept in memory only, they are replaced by indexed stats)
  var cs2Live = [], valLive = [], cs2Past = [], valPast = [], valUp = [];
  var playing = {}; // "match id:map index" -> a Cito-only map that has shown a sign of play (in memory only)
  var cs2LiveAt = 0, valLiveAt = 0, cs2PastAt = 0, valPastAt = 0, valUpAt = 0;
  // Valorant's finished and upcoming lists are kept between visits, so the tab can show them at once. The times stay 0,
  // so the first poll still fetches fresh lists straight away; the live feed is never kept (it is only good for seconds).
  var K_LISTS = "citoLists.v1", LISTS_TTL = 2 * 3600e3;
  (function restoreLists() {
    var v = load(K_LISTS);
    if (v && v.at && Date.now() - v.at < LISTS_TTL) {
      if (Array.isArray(v.valPast)) valPast = v.valPast;
      if (Array.isArray(v.valUp)) valUp = v.valUp;
      if (Array.isArray(v.cs2Past)) cs2Past = v.cs2Past; // so a Cito-filled CS2 match is in Finished from the first paint
    }
  })();
  function saveLists() { save(K_LISTS, { at: Date.now(), valPast: valPast, valUp: valUp, cs2Past: cs2Past }); }
  var logos = { cs2: {}, valorant: {} }; // team name -> logo URL, learned from Cito's lists
  var retryAt = new Map();
  var polling = false; // the live poll is running
  var looking = false; // a zero-stats lookup is running (separate, so neither blocks the other)
  var timer = null;

  var api = {
    want: function () { return null; }, // set by the page: "cs2", "valorant" or null
    onChange: function () {}, // set by the page: re-render after new data
  };

  // ---- matching GRID's series to Cito's matches ----

  // "LVL UP" is "Level UP" with letters dropped; same idea as the OpenDota overlay.
  function abbrev(a, b) {
    a = H.norm(a); b = H.norm(b);
    if (!a || !b || a === b) return false;
    var s = a.length <= b.length ? a : b, l = s === a ? b : a;
    if (s.length < 3 || s.charAt(0) !== l.charAt(0)) return false;
    var i = 0;
    for (var j = 0; j < l.length && i < s.length; j++) if (l.charAt(j) === s.charAt(i)) i++;
    return i === s.length;
  }
  // 3 same name, 2 one contains the other, 1 abbreviation, 0 unrelated
  function sim(a, b) { return H.exact(a, b) ? 3 : H.loose(a, b) ? 2 : abbrev(a, b) ? 1 : 0; }

  function seriesNames(series, st) {
    var fromSeries = (series.teams || []).map(function (t) { return t.baseInfo && t.baseInfo.name; }).filter(Boolean);
    return fromSeries.length === 2 ? fromSeries : ((st && st.teams) || []).map(function (t) { return t.name; }).filter(Boolean);
  }

  // How GRID's two names pair with Cito's two: { flip, tier } or null. Both teams must relate.
  function pairFit(names, c1, c2) {
    var s = Math.min(sim(names[0], c1), sim(names[1], c2));
    var x = Math.min(sim(names[0], c2), sim(names[1], c1));
    if (!s && !x) return null;
    return s >= x ? { flip: false, tier: s } : { flip: true, tier: x };
  }

  // The one Cito match that is this series, or null. Same names (tier 3) pick the nearest in time;
  // looser matches count only when they are the only candidate and start close together.
  function findMatch(list, names, due, t1, t2, startOf) {
    if (names.length !== 2) return null;
    var cands = [];
    list.forEach(function (m) {
      var f = pairFit(names, m[t1], m[t2]);
      if (!f) return;
      var at = Date.parse(m[startOf]);
      var dt = due && at ? Math.abs(at - due) : 0;
      if (dt > TIME_WINDOW) return;
      if (f.tier <= 1 && dt > WEAK_WINDOW) return;
      cands.push({ m: m, f: f, dt: dt });
    });
    if (!cands.length) return null;
    var best = Math.max.apply(null, cands.map(function (c) { return c.f.tier; }));
    var top = cands.filter(function (c) { return c.f.tier === best; }).sort(function (a, b) { return a.dt - b.dt; });
    if (best >= 3) return top[0];
    return top.length === 1 ? top[0] : null;
  }

  // 1 or 2: which of Cito's two teams a GRID team name is (0 when unclear)
  function sideOf(name, c1, c2) {
    var a = sim(name, c1), b = sim(name, c2);
    return a > b ? 1 : b > a ? 2 : 0;
  }

  var due = function (series) { return Date.parse(series.startTimeScheduled); };
  var noStats = function (g) {
    var ps = (g.teams || []).reduce(function (a, t) { return a.concat(t.players || []); }, []);
    return !ps.length || ps.every(function (p) { return !p.kills && !p.deaths && !p.killAssistsGiven && !p.damageDealt; });
  };
  var cleanMap = function (n) { return String(n == null ? "" : n).toLowerCase().replace(/^de_/, "").replace(/[^a-z0-9]/g, ""); };

  // ---- 1. CS2 live overlay: round, timer, map score ----

  function liveCs2(series, st) {
    if (Date.now() - cs2LiveAt > FRESH_MS) return null;
    return findMatch(cs2Live.filter(function (m) { return m.live; }), seriesNames(series, st), due(series), "t1", "t2", "starts");
  }

  // Cito's round, timer and map score go over the map being played. When GRID hasn't started that map
  // yet (it is usually a little behind), the map is added from Cito alone: score, round and timer, with the
  // players listed but no stats until GRID has the map. GRID's numbers take over as soon as it does.
  function staleRow(m, idx) {
    if (Math.max(m.m1, m.m2) >= 13 && Math.min(m.m1, m.m2) <= 11) return true; // a regulation map that is over
    var list = mapsKept[m.id] || mapsLive[m.id] || [];
    return list.some(function (x) { return x.status === "completed" && x.n <= idx && x.s1 === m.m1 && x.s2 === m.m2; });
  }

  api.apply = function (series, st, game) {
    if (game !== "cs2" || !st || st.finished) return st;
    var hit = liveCs2(series, st);
    if (!hit) return st;
    var m = hit.m, idx = m.s1 + m.s2; // maps already decided, so the map being played
    var all = st.games || [];
    var g = all[idx];
    if (g && g.finished) return st;
    if (!st.started && idx > 0) return st; // GRID hasn't started the series and Cito is past Map 1: don't guess
    if (idx > all.length) return st; // GRID is more than one map behind
    if (m.m1 == null || m.m2 == null || m.round == null) return st;
    var pending = !g || !g.started;
    // Between maps Cito's live row keeps describing the map that just ended (its map name, round and score), so
    // don't start the next map from it. Its score is decided, or it matches a map Cito lists as completed.
    if (pending && staleRow(m, idx)) return st;
    // A map only Cito knows about is shown once there is a sign it is being played: a running round timer, a round
    // already won, or a round past the first. A map that is merely set up reads round 1, 0-0 with no timer, and may
    // not start for a long while. Once shown it stays, so the gap between rounds (no timer) doesn't make it vanish.
    if (pending) {
      var playKey = m.id + ":" + idx;
      if (m.left > 0 || m.m1 + m.m2 > 0 || m.round > 1) playing[playKey] = true;
      if (!playing[playKey]) return st;
    }
    if (!pending && m.map && g.map && g.map.name && cleanMap(m.map) !== cleanMap(g.map.name)) return st; // not the same map: leave it
    var base = g;
    if (pending) {
      var roster = (st.teams || []).map(function (t) {
        return { id: t.id, name: t.name, score: 0, won: false, players: (t.players || []).map(function (p) { return { id: p.id, name: p.name }; }) };
      });
      base = Object.assign({}, g || {}, {
        id: g && g.id || "cito-map-" + (idx + 1), sequenceNumber: idx + 1, started: true, finished: false, segments: [],
        map: g && g.map || (m.map ? { name: String(m.map).replace(/^de_/, "") } : null),
        teams: g && g.teams && g.teams.length ? g.teams : roster,
      });
    }
    var ageSec = m.at ? Math.max(0, (Date.now() - Date.parse(m.at)) / 1000) : 0;
    var gridPlayed = (base.teams || []).reduce(function (a, t) { return a + (Number(t.score) || 0); }, 0);
    if (m.m1 + m.m2 < gridPlayed) return st; // GRID is already ahead of this snapshot
    var scores = [m.m1, m.m2];
    var teams = (base.teams || []).map(function (t) {
      var side = sideOf(t.name, m.t1, m.t2);
      var s = side ? scores[side - 1] : null;
      return side && s != null && s >= (Number(t.score) || 0) ? Object.assign({}, t, { score: s }) : t;
    });
    var left = m.left != null && m.left > 0 ? Math.max(0, m.left - ageSec) : null;
    var game2 = Object.assign({}, base, { teams: teams, cito: { round: m.round, left: left, scores: teams.map(function (t) { return t.score; }) } });
    if (pending) game2.citoPending = true;
    var games = all.slice();
    // Cito says the earlier maps are decided: don't leave one showing as live next to this one.
    if (pending) for (var j = 0; j < idx; j++) if (games[j] && games[j].started && !games[j].finished) games[j] = Object.assign({}, games[j], { finished: true });
    games[idx] = game2;
    return Object.assign({}, st, { games: games, started: true });
  };

  // ---- 2. finished maps GRID sent zeros for ----

  // Players for one GRID game team, from Cito's lines. GRID's ids are kept (matched by name) so
  // series totals add up across maps; a name with no GRID twin gets its own id.
  function cs2Players(gt, citoPlayers, rounds) {
    var byName = new Map();
    (gt.players || []).forEach(function (p) { byName.set(H.norm(p.name), p); });
    return citoPlayers.map(function (cp) {
      var twin = byName.get(H.norm(cp.name));
      return {
        id: twin ? twin.id : "cito:" + H.norm(cp.name), name: twin ? twin.name : cp.name,
        kills: cp.k, deaths: cp.d, killAssistsGiven: cp.a, headshots: cp.hs,
        damageDealt: cp.adr != null && rounds ? Math.round(cp.adr * rounds) : null, fkFill: cp.fk, fkNone: cp.fk == null, fromCito: true,
      };
    });
  }

  // The Cito match for a CS2 series: from the live list while it is on, from the recent finished list after.
  function idHit(series, st) {
    var names = seriesNames(series, st);
    return findMatch(cs2Live, names, due(series), "t1", "t2", "starts") || findMatch(cs2Past, names, due(series), "t1", "t2", "start");
  }

  // The Worker's end-of-map snapshots, in the same shape as Cito's finished-map stats.
  function snapMaps(list, m) {
    return list.map(function (x) {
      return { n: x.n, name: x.name, status: "completed", rounds: x.rounds, s1: x.scores && x.scores[m.t1Id], s2: x.scores && x.scores[m.t2Id], players: x.players };
    });
  }

  function fillCs2(series, st) {
    var zero = [];
    (st.games || []).forEach(function (g, i) { if (g.started && g.finished && noStats(g)) zero.push(i); });
    if (!zero.length) return st;
    var hit = idHit(series, st);
    if (!hit) return st;
    // Cito's own finished-map stats are exact; until they are processed, the snapshot taken when the map ended stands in.
    var indexed = mapsKept[hit.m.id] || mapsLive[hit.m.id] || [];
    var snap = snapKept[hit.m.id] ? snapMaps(snapKept[hit.m.id], hit.m) : [];
    var pick = function (list, n) { return list.filter(function (x) { return x.n === n && x.status === "completed" && x.players.length >= 8; })[0]; };
    var out = null, filled = [], how = "indexed";
    zero.forEach(function (i) {
      var cm = pick(indexed, i + 1);
      how = "indexed";
      if (!cm) { cm = pick(snap, i + 1); how = "snapshot"; }
      var g = st.games[i];
      if (!cm) return;
      var gridTotal = (g.teams || []).reduce(function (a, t) { return a + (Number(t.score) || 0); }, 0);
      var citoTotal = cm.s1 != null && cm.s2 != null ? cm.s1 + cm.s2 : cm.rounds;
      if (gridTotal && gridTotal !== citoTotal) return; // scores disagree: not the same map
      var teams = (g.teams || []).map(function (gt) {
        var side = sideOf(gt.name, hit.m.t1, hit.m.t2);
        if (!side) return null;
        var id = side === 1 ? hit.m.t1Id : hit.m.t2Id, nm = side === 1 ? hit.m.t1 : hit.m.t2;
        var mine = cm.players.filter(function (p) { return p.teamId ? p.teamId === id : H.exact(p.team, nm); });
        return Object.assign({}, gt, { players: cs2Players(gt, mine, cm.rounds) });
      });
      if (teams.some(function (t) { return !t || t.players.length < 4; })) return;
      out = out || Object.assign({}, st, { games: st.games.slice() });
      out.games[i] = Object.assign({}, g, { teams: teams, citoFill: how });
      filled.push(i + 1);
    });
    if (!out) return st;
    out.cito = { fallback: true, maps: filled };
    return out;
  }

  function valPlayers(gt, list, rounds) {
    var byName = new Map();
    (gt.players || []).forEach(function (p) { byName.set(H.norm(p.name), p); });
    return list.map(function (cp) {
      var twin = byName.get(H.norm(cp.nick));
      return {
        id: twin ? twin.id : "cito:" + H.norm(cp.nick), name: twin ? twin.name : cp.nick, character: { name: cp.agent },
        kills: cp.k, deaths: cp.d, killAssistsGiven: cp.a, damageDealt: cp.adr != null && rounds ? Math.round(cp.adr * rounds) : null,
        fkFill: cp.fk, fkNone: cp.fk == null, fromCito: true,
      };
    });
  }

  function fillVal(series, st) {
    var zero = [];
    (st.games || []).forEach(function (g, i) { if (g.started && g.finished && noStats(g)) zero.push(i); });
    if (!zero.length) return st;
    var hit = findMatch(valPast, seriesNames(series, st), due(series), "t1", "t2", "starts");
    var vm = hit && valKept[hit.m.id];
    if (!vm) return st;
    var out = null, filled = [];
    zero.forEach(function (i) {
      var cg = vm.games[i], g = st.games[i];
      if (!cg || !cg.players || cg.players.length < 8) return;
      var gridTotal = (g.teams || []).reduce(function (a, t) { return a + (Number(t.score) || 0); }, 0);
      if (gridTotal && gridTotal !== (cg.s1 || 0) + (cg.s2 || 0)) return;
      var teams = (g.teams || []).map(function (gt) {
        var side = sideOf(gt.name, vm.t1, vm.t2);
        if (!side) return null;
        var mine = cg.players.filter(function (p) { return p.side === (side === 1 ? "team1" : "team2"); });
        return Object.assign({}, gt, { players: valPlayers(gt, mine, (cg.s1 || 0) + (cg.s2 || 0)) });
      });
      if (teams.some(function (t) { return !t || t.players.length < 4; })) return;
      out = out || Object.assign({}, st, { games: st.games.slice() });
      out.games[i] = Object.assign({}, g, { teams: teams, citoFill: true });
      filled.push(i + 1);
    });
    if (!out) return st;
    out.cito = { fallback: true, maps: filled };
    return out;
  }

  api.fill = function (series, st, game) {
    if (!st || !st.started) return st;
    return game === "cs2" ? fillCs2(series, st) : game === "valorant" ? fillVal(series, st) : st;
  };

  // ---- 4. CS2 matches GRID lists but has no data for ----

  var NOGRID_HOURS = 48; // only matches this recent are looked up (Cito's finished list covers 3 days)
  var bareWindow = function (series) {
    var at = due(series);
    return !series.cito && !!at && at < Date.now() && at > Date.now() - NOGRID_HOURS * 3600e3;
  };
  // How soon to ask about the same match again: quickly while Cito may still be processing it, then less and less.
  function mapsRetryMs(m) {
    var age = Date.now() - (Date.parse(m.end) || Date.now());
    return age < 2 * 3600e3 ? RETRY_MS : age < 6 * 3600e3 ? 15 * 60e3 : 60 * 60e3;
  }
  // Maps of a match: Cito's own finished-map stats, or the end-of-map snapshots the Worker saved, per map number.
  function bareMaps(m) {
    var indexed = mapsKept[m.id] || mapsLive[m.id] || [];
    var snap = snapKept[m.id] ? snapMaps(snapKept[m.id], m) : [];
    var ns = {};
    indexed.concat(snap).forEach(function (x) { ns[x.n] = true; });
    var out = [];
    Object.keys(ns).map(Number).sort(function (a, b) { return a - b; }).forEach(function (n) {
      var pick = function (list) { return list.filter(function (x) { return x.n === n && x.status === "completed" && x.players.length >= 8; })[0]; };
      var cm = pick(indexed), how = "indexed";
      if (!cm) { cm = pick(snap); how = "snapshot"; }
      if (cm) out.push({ cm: cm, how: how });
    });
    return out;
  }

  // The state for a GRID series that has none (or never started) when Cito lists the match as completed; null otherwise.
  api.noGrid = function (series, st) {
    if ((st && st.started) || !bareWindow(series)) return null;
    var names = seriesNames(series, null);
    var hit = findMatch(cs2Past, names, due(series), "t1", "t2", "start");
    if (!hit || !/^completed$/i.test(hit.m.status || "")) return null;
    var m = hit.m;
    var gt = (series.teams || []).map(function (t) { return { id: t.baseInfo && t.baseInfo.id, name: t.baseInfo && t.baseInfo.name }; });
    if (gt.length !== 2) return null;
    var sides = gt.map(function (t) { return sideOf(t.name, m.t1, m.t2); });
    if (!sides[0] || !sides[1] || sides[0] === sides[1]) return null;
    var pts = function (i, a, b) { return sides[i] === 1 ? a : b; };
    var games = [];
    bareMaps(m).forEach(function (x, gi) {
      var cm = x.cm;
      var teams = gt.map(function (t, i) {
        var id = sides[i] === 1 ? m.t1Id : m.t2Id, nm = sides[i] === 1 ? m.t1 : m.t2;
        var mine = cm.players.filter(function (p) { return p.teamId ? p.teamId === id : H.exact(p.team, nm); });
        var sc = pts(i, cm.s1, cm.s2), other = pts(i, cm.s2, cm.s1);
        return { id: t.id, name: t.name, score: sc, won: sc != null && other != null && sc > other, players: cs2Players({ players: [] }, mine, cm.rounds) };
      });
      if (teams.some(function (t) { return t.players.length < 4; })) return;
      games.push({
        id: m.id + ":" + cm.n, sequenceNumber: cm.n, started: true, finished: true, map: { name: String(cm.name || "").replace(/^de_/, "") },
        segments: [], teams: teams, cito: { source: true }, citoFill: x.how === "snapshot" ? "snapshot" : true,
      });
    });
    // Series totals: each player's lines added up over the maps that have stats.
    var totals = gt.map(function (t, ti) {
      var acc = new Map();
      games.forEach(function (g) {
        g.teams[ti].players.forEach(function (p) {
          var a = acc.get(p.id) || { id: p.id, name: p.name, kills: 0, deaths: 0, killAssistsGiven: null, headshots: null, damageDealt: null, fkFill: 0, fkNone: false, fromCito: true };
          a.kills += p.kills || 0; a.deaths += p.deaths || 0;
          // A figure Cito didn't send stays missing; it is not turned into a 0.
          if (p.killAssistsGiven != null) a.killAssistsGiven = (a.killAssistsGiven || 0) + p.killAssistsGiven;
          if (p.headshots != null) a.headshots = (a.headshots || 0) + p.headshots;
          a.fkFill += p.fkFill || 0; if (p.fkNone) a.fkNone = true;
          if (p.damageDealt != null) a.damageDealt = (a.damageDealt || 0) + p.damageDealt;
          acc.set(p.id, a);
        });
      });
      return Array.from(acc.values());
    });
    var s = [pts(0, m.s1, m.s2), pts(1, m.s1, m.s2)];
    return {
      valid: true, started: true, finished: true, updatedAt: m.end || null, format: (Number(m.bo) || Number(/(\d+)/.exec((series.format && series.format.nameShortened) || "")?.[1])) ? "best-of-" + (Number(m.bo) || Number(/(\d+)/.exec(series.format.nameShortened)[1])) : null, source: "cito", citoNoGrid: true,
      citoWhy: m.stats ? null : m.why || "unavailable", games: games,
      teams: gt.map(function (t, i) { return { id: t.id, name: t.name, score: s[i], won: s[i] > s[1 - i], players: totals[i] }; }),
    };
  };

  // Looks up one such match: its maps (only when Cito says it has player stats, so a match with none costs no Cito call)
  // and the Worker's end-of-map snapshots (a read of the Worker's own copy, no Cito call).
  async function lookNoGrid(m) {
    var id = m.id, changed = false;
    if (m.stats && !mapsKept[id] && !(retryAt.get(id) > Date.now())) {
      var res = await get("/cito/cs2/maps/" + id);
      if (res.status === 200 && res.json) {
        mapsKept[id] = res.json; trimKept(mapsKept); save(K_MAPS, mapsKept); delete mapsLive[id];
        changed = true;
      } else retryAt.set(id, Date.now() + mapsRetryMs(m)); // not processed yet
    }
    if (!mapsKept[id] && !(retryAt.get("snap:" + id) > Date.now())) {
      var sn = await get("/cito/cs2/snapshot/" + id);
      var age = Date.now() - (Date.parse(m.end) || 0);
      retryAt.set("snap:" + id, Date.now() + (age < 15 * 60e3 ? SNAP_RETRY_MS : 30 * 60e3));
      if (sn.status === 200 && sn.json && sig(sn.json) !== sig(snapKept[id])) { snapKept[id] = sn.json; changed = true; }
    }
    return changed;
  }

  // ---- 3. Valorant matches GRID doesn't list ----

  function covered(gridRows, m) {
    return gridRows.some(function (r) {
      var names = seriesNames(r.s, r.st);
      var f = names.length === 2 && pairFit(names, m.t1, m.t2);
      if (!f) return false;
      var d = Math.abs(due(r.s) - Date.parse(m.starts));
      return !(d > TIME_WINDOW) && (f.tier >= 2 || !(d > WEAK_WINDOW));
    });
  }

  function seriesFor(m) {
    return {
      id: "cito:" + m.id, type: "ESPORTS", startTimeScheduled: m.starts || m.at, title: { nameShortened: "val" },
      tournament: { name: m.event, parent: { nameShortened: m.event } }, format: { nameShortened: m.bo },
      teams: [{ baseInfo: { name: m.t1 } }, { baseInfo: { name: m.t2 } }], cito: { id: m.id, game: "valorant" },
    };
  }

  function stateFor(m) {
    var final = /^completed$/i.test(m.status || "");
    var decided = m.s1 + m.s2;
    var detail = valKept[m.id];
    var games = (m.games || []).map(function (g, i) {
      var fin = final || i < decided;
      // Cito lists every map of the series, played or not. Only the map in progress counts as live, and only
      // once rounds have been played on it; later maps are left out until they start.
      if (!fin && !(i === decided && (g.s1 || 0) + (g.s2 || 0) > 0)) return null;
      var dg = detail && detail.games && detail.games[i];
      var line = function (side) {
        // Finished maps use Cito's stat lines; the map in progress only has the roster and agents so far.
        var src = dg && dg.players ? dg.players : (g.players || []);
        return src.filter(function (p) { return p.side === side; }).map(function (cp) {
          return {
            id: (cp.tag || side) + ":" + H.norm(cp.nick), name: cp.nick, character: { name: cp.agent }, kills: cp.k, deaths: cp.d,
            killAssistsGiven: cp.a, damageDealt: cp.adr != null ? Math.round(cp.adr * ((g.s1 || 0) + (g.s2 || 0))) : null, fkFill: cp.fk, fkNone: cp.fk == null, fromCito: true,
          };
        });
      };
      return {
        id: m.id + ":" + (i + 1), sequenceNumber: i + 1, started: true, finished: fin, map: { name: g.map }, segments: [], cito: { source: true, rosterOnly: !fin && !!(g.players && g.players.length) },
        teams: [
          { id: m.t1, name: m.t1, score: g.s1, won: fin && g.s1 > g.s2, players: line("team1") },
          { id: m.t2, name: m.t2, score: g.s2, won: fin && g.s2 > g.s1, players: line("team2") },
        ],
      };
    }).filter(Boolean);
    // Series totals: each player's lines added up over the maps that have stats (a map in progress has none yet).
    var totals = [0, 1].map(function (ti) {
      var acc = new Map();
      games.forEach(function (g) {
        ((g.teams[ti] || {}).players || []).forEach(function (p) {
          if (p.kills == null) return;
          var a = acc.get(p.id) || { id: p.id, name: p.name, character: p.character, kills: 0, deaths: 0, killAssistsGiven: 0, damageDealt: null, fkFill: 0 };
          a.kills += p.kills || 0; a.deaths += p.deaths || 0; a.killAssistsGiven += p.killAssistsGiven || 0;
          if (p.damageDealt != null) a.damageDealt = (a.damageDealt || 0) + p.damageDealt;
          acc.set(p.id, a);
        });
      });
      return Array.from(acc.values());
    });
    // No map has stats yet (the first map is still being played): list the live map's roster with dashes
    // instead of an empty table.
    var rosterTotal = false;
    totals = totals.map(function (t, ti) {
      if (t.length) return t;
      for (var gi = games.length - 1; gi >= 0; gi--) {
        var ps = (games[gi].teams[ti] || {}).players || [];
        if (ps.length) {
          rosterTotal = true;
          return ps.map(function (p) { return { id: p.id, name: p.name, character: p.character, kills: null, deaths: null, killAssistsGiven: null, damageDealt: null, fromCito: true }; });
        }
      }
      return t;
    });
    return {
      valid: true, started: true, finished: final, updatedAt: m.at, format: m.bo, source: "cito", citoRosterTotal: rosterTotal, games: games,
      teams: [
        { id: m.t1, name: m.t1, score: m.s1, won: final && m.s1 > m.s2, players: totals[0] },
        { id: m.t2, name: m.t2, score: m.s2, won: final && m.s2 > m.s1, players: totals[1] },
      ],
    };
  }

  // Cito's Valorant matches (live now, finished today) that none of GRID's rows cover.
  var lastGrid = []; // GRID's rows from the latest render, so the poll knows which Cito matches are extra
  api.extraRows = function (gridRows) {
    lastGrid = gridRows;
    var midnight = new Date();
    midnight.setHours(0, 0, 0, 0);
    var live = Date.now() - valLiveAt <= FRESH_MS ? valLive : [];
    var liveNow = {};
    live.forEach(function (m) { liveNow[m.id] = true; });
    var seen = {};
    var rows = live.concat(valPast).filter(function (m) {
      if (seen[m.id]) return false;
      seen[m.id] = true;
      var at = Date.parse(m.starts);
      // Finished matches are only listed for today; one that is live stays however long ago it started (a Bo5 can cross midnight).
      return (liveNow[m.id] || !(at && at < midnight.getTime())) && !covered(gridRows, m);
    }).map(function (m) {
      var st = stateFor(m);
      return { s: seriesFor(m), st: st, k: st.finished ? "final" : "live" };
    });
    // Scheduled matches from the next few days. Matches with both teams still to be decided, ones GRID lists,
    // and ones already live or finished above are left out; a card with no state shows as "Scheduled".
    var now = Date.now(), tbd = function (n) { return !n || /^(tbd|tba)\b/i.test(String(n).trim()); };
    valUp.forEach(function (m) {
      var at = Date.parse(m.starts);
      if (seen[m.id] || !at || at < now - 30 * 60e3 || at > now + UPCOMING_DAYS * 864e5) return;
      if (tbd(m.t1) && tbd(m.t2)) return;
      if (covered(gridRows, m)) return;
      seen[m.id] = true;
      rows.push({ s: seriesFor(m), st: null, k: "upcoming" });
    });
    return rows;
  };

  // State of one Cito-only match for its detail view (null if Cito no longer lists it).
  api.stateFor = function (series) {
    var id = series.cito && series.cito.id;
    var m = valLive.concat(valPast).filter(function (x) { return x.id === id; })[0];
    return m ? stateFor(m) : null;
  };

  // ---- fetching ----

  async function get(path) {
    var res = await fetch(WORKER + path);
    return { status: res.status, json: res.status === 200 || res.status === 202 ? await res.json() : null };
  }
  var ok = function (r) { return r.status === 200 && r.json; };
  var sig = function (x) { return JSON.stringify(x); };

  function learnLogos(game, rows) {
    (rows || []).forEach(function (m) {
      if (m.l1 && /^https:\/\//.test(m.l1) && m.t1) logos[game][H.norm(m.t1)] = m.l1;
      if (m.l2 && /^https:\/\//.test(m.l2) && m.t2) logos[game][H.norm(m.t2)] = m.l2;
    });
  }

  // A team's logo from Cito, for teams GRID has none for and for the matches only Cito lists.
  api.logo = function (series, name) {
    var g = series && series.title && series.title.nameShortened;
    var game = g === "val" ? "valorant" : g === "cs2" ? "cs2" : null;
    return game && name ? logos[game][H.norm(name)] || null : null;
  };

  async function refreshList(path, kind) {
    var r = await get(path);
    if (!ok(r)) return false;
    var before = sig(kind === "cs2live" ? cs2Live : kind === "vallive" ? valLive : kind === "cs2past" ? cs2Past : kind === "valup" ? valUp : valPast);
    if (kind === "cs2live") { cs2Live = r.json; cs2LiveAt = Date.now(); }
    else if (kind === "vallive") { valLive = r.json; valLiveAt = Date.now(); }
    else if (kind === "cs2past") { cs2Past = r.json; cs2PastAt = Date.now(); }
    else if (kind === "valup") { valUp = r.json; valUpAt = Date.now(); }
    else { valPast = r.json; valPastAt = Date.now(); }
    learnLogos(kind.slice(0, 3) === "cs2" ? "cs2" : "valorant", r.json);
    var changed = sig(r.json) !== before;
    if (changed && (kind === "valpast" || kind === "valup" || kind === "cs2past")) saveLists();
    return changed;
  }

  // The live feed of the game being watched (and Valorant's finished list), on a timer.
  api.poll = async function () {
    var w = api.want();
    if (!w || polling || document.hidden) return;
    polling = true;
    var changed = false;
    try {
      if (w === "cs2") changed = await refreshList("/cito/cs2/live", "cs2live");
      else {
        // The live feed, the finished list and the schedule are asked for together, not one after another.
        var jobs = [refreshList("/cito/valorant/live", "vallive")];
        if (Date.now() - valPastAt > PAST_REFRESH_MS && !(retryAt.get("valpast") > Date.now())) {
          jobs.push(refreshList("/cito/valorant/past", "valpast").then(function (c) {
            if (!c && !valPastAt) retryAt.set("valpast", Date.now() + RETRY_MS);
            return c;
          }));
        }
        if (Date.now() - valUpAt > UPCOMING_REFRESH_MS && !(retryAt.get("valup") > Date.now())) {
          jobs.push(refreshList("/cito/valorant/upcoming", "valup").then(function (c) {
            if (!c && !valUpAt) retryAt.set("valup", Date.now() + RETRY_MS);
            return c;
          }));
        }
        var results = await Promise.all(jobs.map(function (j) { return j.catch(function () { return false; }); }));
        changed = results.some(Boolean);
        // Finished Valorant matches the Worker kept player lines for: fetch each once.
        for (var m of valPast.slice(0, 40)) {
          if (valKept[m.id] || !/^completed$/i.test(m.status || "") || retryAt.get(m.id) > Date.now()) continue;
          if (covered(lastGrid, m)) continue; // GRID lists it: only the zero-stats fill needs its lines
          var r = await get("/cito/valorant/match/" + m.id);
          if (ok(r)) { valKept[m.id] = r.json; trimKept(valKept); save(K_VAL, valKept); changed = true; }
          else retryAt.set(m.id, Date.now() + RETRY_MS);
        }
      }
    } catch (e) {
      /* offline or the Worker is down: GRID's data stays as it is, and the next poll retries */
    } finally {
      polling = false;
    }
    if (changed) api.onChange();
  };

  // Called with the rows on screen: [{ s, st }]. Looks only when a finished GRID map has no stats.
  api.consider = async function (rows, game) {
    if (looking || (game !== "cs2" && game !== "valorant")) return;
    var need = rows.filter(function (r) { return r.st && r.st.started && (r.st.games || []).some(function (g) { return g.started && g.finished && noStats(g); }); });
    // CS2 matches GRID has nothing for: looked up in Cito's finished list.
    var bare = game === "cs2" ? rows.filter(function (r) { return !(r.st && r.st.started) && bareWindow(r.s); }) : [];
    if (!need.length && !bare.length) return;
    looking = true;
    var changed = false;
    try {
      if (game === "cs2") {
        if (Date.now() - cs2PastAt > PAST_REFRESH_MS && !(retryAt.get("cs2past") > Date.now())) {
          if (await refreshList("/cito/cs2/past", "cs2past")) changed = true;
          else if (!cs2PastAt) retryAt.set("cs2past", Date.now() + RETRY_MS);
        }
        for (var r of need) {
          var hit = idHit(r.s, r.st);
          if (!hit || mapsKept[hit.m.id]) continue;
          var id = hit.m.id;
          // The maps GRID sent zeros for. Once Cito's own stats cover all of them there is nothing more to ask.
          var zero = [];
          (r.st.games || []).forEach(function (g, i) { if (g.started && g.finished && noStats(g)) zero.push(i + 1); });
          var have = mapsLive[id] || [];
          if (zero.every(function (n) { return have.some(function (x) { return x.n === n && x.status === "completed" && x.players.length >= 8; }); })) continue;
          // Cito's finished-map stats, once it lists the match as having them, or as soon as a map of a
          // match still being played has ended and Cito has processed it.
          if ((hit.m.stats || hit.m.live) && !(retryAt.get(id) > Date.now())) {
            var res = await get("/cito/cs2/maps/" + id);
            if (res.status === 200 && res.json) {
              var over = res.json.every(function (x) { return x.status === "completed"; });
              if (over) { mapsKept[id] = res.json; trimKept(mapsKept); save(K_MAPS, mapsKept); delete mapsLive[id]; }
              else { mapsLive[id] = res.json; retryAt.set(id, Date.now() + LIVE_MAPS_MS); }
              changed = true;
              var got = mapsLive[id] || [];
              if (over || zero.every(function (n) { return got.some(function (x) { return x.n === n && x.status === "completed" && x.players.length >= 8; }); })) continue;
            } else retryAt.set(id, Date.now() + (hit.m.live ? LIVE_MAPS_MS : RETRY_MS)); // not processed yet
          }
          // Meanwhile, the stats the Worker saved when each map ended (from Cito's webhooks).
          if (!(retryAt.get("snap:" + id) > Date.now())) {
            var sn = await get("/cito/cs2/snapshot/" + id);
            retryAt.set("snap:" + id, Date.now() + SNAP_RETRY_MS);
            if (sn.status === 200 && sn.json && sig(sn.json) !== sig(snapKept[id])) { snapKept[id] = sn.json; changed = true; }
          }
        }
        var seenBare = {};
        for (var b of bare) {
          var bh = idHit(b.s, null);
          if (!bh || seenBare[bh.m.id] || !/^completed$/i.test(bh.m.status || "")) continue;
          seenBare[bh.m.id] = true;
          if (await lookNoGrid(bh.m)) changed = true;
        }
      } else if (Date.now() - valPastAt > PAST_REFRESH_MS && !(retryAt.get("valpast") > Date.now())) {
        // The Valorant poll loads the list and the player lines; this just makes sure it has run.
        if (await refreshList("/cito/valorant/past", "valpast")) changed = true;
        else if (!valPastAt) retryAt.set("valpast", Date.now() + RETRY_MS);
        for (var m of valPast.slice(0, 40)) {
          if (valKept[m.id] || !/^completed$/i.test(m.status || "") || retryAt.get(m.id) > Date.now()) continue;
          if (!need.some(function (x) { return findMatch([m], seriesNames(x.s, x.st), due(x.s), "t1", "t2", "starts"); })) continue;
          var vr = await get("/cito/valorant/match/" + m.id);
          if (ok(vr)) { valKept[m.id] = vr.json; trimKept(valKept); save(K_VAL, valKept); changed = true; }
          else retryAt.set(m.id, Date.now() + RETRY_MS);
        }
      }
    } catch (e) {
      /* the next refresh tries again */
    } finally {
      looking = false;
    }
    if (changed) api.onChange();
  };

  api.start = function () {
    clearInterval(timer);
    timer = setInterval(api.poll, POLL_MS);
    api.poll();
  };

  window.Cito = api;
})();
