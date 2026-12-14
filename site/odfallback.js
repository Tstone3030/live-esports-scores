// OpenDota fallback for Dota 2. GRID stays the first choice. When GRID has nothing for a
// series long after it was due, or has a finished map with no player stats, the finished
// map(s) come from OpenDota instead: the Worker finds the series in OpenDota's recent pro
// matches and fetches each finished map once (the Worker keeps it, so it is one call per map,
// ever). Results are remembered in this browser too, so an open or reloaded match never asks
// again. Anything unclear (names, times, scores that disagree) leaves GRID's data as it is.
(function () {
  var H = window.ODOverlay.helpers;
  var WORKER = window.CONFIG.WORKER_URL;
  var DUE_GRACE_MS = 30 * 60e3; // give GRID this long past the scheduled start before looking elsewhere
  var PRO_REFRESH_MS = 5 * 60e3; // look for new matches at most this often
  var RETRY_MS = 5 * 60e3; // a map OpenDota hasn't finished processing is asked for again after this
  var MATCHES_MAX = 80;
  var K_MATCHES = "odMatches.v1", K_HEROES = "odHeroes.v1", K_SERIES = "odSeries.v1";

  function load(key, fallback) { try { return JSON.parse(localStorage.getItem(key)) || fallback; } catch (e) { return fallback; } }
  function save(key, v) { try { localStorage.setItem(key, JSON.stringify(v)); } catch (e) { /* full or blocked */ } }

  var matches = load(K_MATCHES, {}); // match_id -> trimmed finished match
  var seriesMatches = load(K_SERIES, {}); // GRID series id -> [match_id] in play order
  var heroes = (function () { var h = load(K_HEROES, null); return h && Date.now() - h.at < 7 * 86400e3 ? h.map : null; })();
  var proRows = [];
  var proAt = 0;
  var retryAt = new Map(); // match_id or "pro" -> time before which we don't ask again
  var busy = false;

  var api = { onChange: function () {} };

  function remember(m) {
    matches[m.match_id] = m;
    var ids = Object.keys(matches);
    while (ids.length > MATCHES_MAX) delete matches[ids.shift()];
    save(K_MATCHES, matches);
  }

  function teamNames(series) {
    return (series.teams || []).map(function (t) { return t.baseInfo && t.baseInfo.name; }).filter(Boolean);
  }

  var gameNoStats = function (g) {
    var ps = (g.teams || []).reduce(function (a, t) { return a.concat(t.players || []); }, []);
    return !ps.length || ps.every(function (p) { return !p.kills && !p.deaths && !p.killAssistsGiven; });
  };

  // What is missing: "series" (GRID has no maps at all), "maps" (finished maps without player
  // stats) or false. Never before the series is well past its scheduled start.
  function need(series, st) {
    var due = Date.parse(series.startTimeScheduled);
    if (!due || Date.now() < due + DUE_GRACE_MS) return false;
    if (!st || !st.started || !(st.games || []).some(function (g) { return g.started; })) return "series";
    return (st.games || []).some(function (g) { return g.finished && gameNoStats(g); }) ? "maps" : false;
  }

  // The series' maps in OpenDota's recent pro matches, oldest first. Exact team names win; a
  // loose match is only accepted when every candidate has the same two teams.
  function findMaps(series) {
    var names = teamNames(series);
    var due = Date.parse(series.startTimeScheduled);
    if (names.length !== 2 || !due) return [];
    var inWindow = proRows.filter(function (m) { var t = m.start_time * 1000; return t >= due - 3 * 3600e3 && t <= due + 16 * 3600e3; });
    var pair = function (m, eq) {
      return (eq(m.radiant_name, names[0]) && eq(m.dire_name, names[1])) || (eq(m.radiant_name, names[1]) && eq(m.dire_name, names[0]));
    };
    var hit = inWindow.filter(function (m) { return pair(m, H.exact); });
    if (!hit.length) {
      hit = inWindow.filter(function (m) { return pair(m, H.loose); });
      var keys = {};
      hit.forEach(function (m) { keys[[H.norm(m.radiant_name), H.norm(m.dire_name)].sort().join("|")] = 1; });
      if (Object.keys(keys).length > 1) return [];
    }
    if (!hit.length) {
      // One team matches and the other is spelled differently ("LVL UP" / "Level UP"). Accept
      // only when exactly one series in the window involves the matched team and its first map
      // started within 90 minutes of the scheduled time.
      var first = {}; // series -> start of its first map
      var rows = inWindow.filter(function (m) { return H.oneSide(names, m.radiant_name, m.dire_name); });
      rows.forEach(function (m) { var k = m.series_id || "m" + m.match_id; first[k] = Math.min(first[k] || Infinity, m.start_time * 1000); });
      var near = Object.keys(first).filter(function (k) { return Math.abs(first[k] - due) <= 90 * 60e3; });
      if (near.length !== 1) return [];
      var cand = rows.filter(function (m) { return String(m.series_id || "m" + m.match_id) === near[0]; });
      hit = cand;
    }
    var groups = {};
    hit.forEach(function (m) { (groups[m.series_id || 0] = groups[m.series_id || 0] || []).push(m); });
    var best = null;
    Object.keys(groups).forEach(function (k) {
      var g = groups[k].sort(function (a, b) { return a.start_time - b.start_time; });
      var d = Math.abs(g[0].start_time * 1000 - due);
      if (!best || d < best.d) best = { d: d, g: g };
    });
    return best ? best.g.map(function (m) { return String(m.match_id); }) : [];
  }

  var pid = function (p) { return p.account_id > 0 ? String(p.account_id) : "slot" + p.player_slot; };
  function toPlayer(p, i) {
    return {
      id: pid(p), name: (p.name || "").trim() || p.personaname || "Player " + (i + 1),
      kills: p.kills, deaths: p.deaths, killAssistsGiven: p.assists, netWorth: p.net_worth, experiencePoints: p.total_xp,
      character: { name: (heroes && heroes[p.hero_id]) || null }, alive: null,
    };
  }

  // One finished OpenDota map as a GRID-shaped game, or null when its teams don't line up.
  function toGame(series, m, n, baseTeams) {
    var teams = baseTeams || (series.teams || []).map(function (t) { return { id: t.baseInfo.id, name: t.baseInfo.name }; });
    if (teams.length !== 2) return null;
    var sides = H.sides(teams.map(function (t) { return t.name; }), m.radiant_name, m.dire_name);
    if (!sides) return null;
    return {
      id: "od-" + m.match_id, sequenceNumber: n, started: true, finished: true, map: null, clock: null,
      od: { fallback: true, ended: true },
      teams: teams.map(function (t, i) {
        var rad = sides[i] === "radiant";
        var kills = rad ? m.radiant_score : m.dire_score;
        return Object.assign({}, t, {
          score: kills, kills: kills, won: m.radiant_win === rad,
          players: m.players.filter(function (p) { return !!p.isRadiant === rad; }).map(toPlayer),
        });
      }),
    };
  }

  // Series totals: per-player sums across the maps.
  function totals(games, teamIds) {
    return teamIds.map(function (id) {
      var acc = new Map();
      games.forEach(function (g) {
        var t = (g.teams || []).find(function (x) { return x.id === id; });
        (t && t.players || []).forEach(function (p) {
          var a = acc.get(p.id) || { id: p.id, name: p.name, kills: 0, deaths: 0, killAssistsGiven: 0 };
          a.kills += p.kills || 0; a.deaths += p.deaths || 0; a.killAssistsGiven += p.killAssistsGiven || 0;
          acc.set(p.id, a);
        });
      });
      return Array.from(acc.values());
    });
  }

  api.apply = function (series, st) {
    if (!heroes) return st;
    var kind = need(series, st);
    if (!kind) return st;
    var ids = (seriesMatches[series.id] || []).filter(function (id) { return matches[id]; });
    if (!ids.length) return st;
    var ms = ids.map(function (id) { return matches[id]; });

    if (kind === "series") {
      var base = (series.teams || []).map(function (t) { return { id: t.baseInfo.id, name: t.baseInfo.name }; });
      var games = [];
      for (var i = 0; i < ms.length; i++) {
        var g = toGame(series, ms[i], i + 1, base);
        if (!g) return st;
        games.push(g);
      }
      var wins = base.map(function (t) { return games.filter(function (g) { return g.teams.find(function (x) { return x.id === t.id; }).won; }).length; });
      var format = (series.format && series.format.nameShortened) || "";
      var bestOf = Number(/(\d+)/.exec(format) && /(\d+)/.exec(format)[1]) || 0;
      var last = ms[ms.length - 1];
      var done = bestOf ? wins.some(function (w) { return w >= Math.floor(bestOf / 2) + 1; }) : Date.now() - (last.start_time + last.duration) * 1000 > 45 * 60e3;
      var tot = totals(games, base.map(function (t) { return t.id; }));
      return {
        id: series.id, valid: true, started: true, finished: done, updatedAt: null, format: format || null,
        teams: base.map(function (t, i) { return Object.assign({}, t, { score: wins[i], won: done && wins[i] === Math.max.apply(null, wins), players: tot[i] }); }),
        games: games, od: { fallback: true },
      };
    }

    // "maps": fill finished maps that have no player stats, pairing by play order. Skip a map
    // when the winner or the kill totals disagree with what GRID has: it is probably not the same map.
    var out = Object.assign({}, st, { games: st.games.slice() });
    var filled = [];
    st.games.forEach(function (g, i) {
      if (!g.finished || !gameNoStats(g) || !ms[i]) return;
      var cand = toGame(series, ms[i], i + 1, (g.teams || []).map(function (t) { return { id: t.id, name: t.name }; }));
      if (!cand) return;
      var clash = (g.teams || []).some(function (t, j) {
        var c = cand.teams[j];
        if (typeof t.won === "boolean" && t.won !== c.won && (g.teams || []).some(function (x) { return x.won; })) return true;
        var gk = typeof t.kills === "number" ? t.kills : t.score;
        return gk > 0 && gk !== c.kills;
      });
      if (clash) return;
      out.games[i] = Object.assign({}, g, { teams: g.teams.map(function (t, j) { return Object.assign({}, t, { players: cand.teams[j].players, score: t.score || cand.teams[j].score, kills: cand.teams[j].kills }); }), od: { fallback: true, ended: true } });
      filled.push(i + 1);
    });
    if (!filled.length) return st;
    var started = out.games.filter(function (g) { return g.started; });
    if (started.every(function (g) { return g.od && g.od.fallback; })) {
      var tot2 = totals(started, st.teams.map(function (t) { return t.id; }));
      out.teams = st.teams.map(function (t, i) { return Object.assign({}, t, { players: tot2[i] }); });
    }
    out.od = { fallback: true, maps: filled };
    return out;
  };

  async function get(path) {
    var res = await fetch(WORKER + path);
    return { status: res.status, json: res.status === 200 || res.status === 202 ? await res.json() : null };
  }

  // Called with the Dota 2 rows on screen: [{ s, st }]. Looks only when something needs it.
  api.consider = async function (rows) {
    var todo = rows.filter(function (r) {
      if (!need(r.s, r.st)) return false;
      var d = api.apply(r.s, r.st); // a series already completed from saved maps needs no new look
      return !(d !== r.st && d && d.finished);
    });
    if (!todo.length || busy) return;
    busy = true;
    var changed = false;
    try {
      if (!heroes && !(retryAt.get("heroes") > Date.now())) {
        var h = await get("/opendota/heroes");
        if (h.json) { heroes = h.json; save(K_HEROES, { at: Date.now(), map: heroes }); changed = true; }
        else retryAt.set("heroes", Date.now() + RETRY_MS); // e.g. the Worker hasn't been updated yet
      }
      if (!heroes) return; // hero names are needed to show a map
      if (Date.now() - proAt > PRO_REFRESH_MS && !(retryAt.get("pro") > Date.now())) {
        var p = await get("/opendota/pro");
        if (p.json) { proRows = p.json; proAt = Date.now(); }
        else retryAt.set("pro", Date.now() + RETRY_MS);
      }
      for (var r of todo) {
        var ids = findMaps(r.s);
        if (!ids.length) continue;
        var known = seriesMatches[r.s.id] || [];
        if (ids.join() !== known.join()) { seriesMatches[r.s.id] = ids; save(K_SERIES, seriesMatches); changed = true; }
        for (var id of ids) {
          if (matches[id] || retryAt.get(id) > Date.now()) continue;
          var m = await get("/opendota/match/" + id);
          if (m.status === 200 && m.json) { remember(m.json); changed = true; }
          else retryAt.set(id, Date.now() + RETRY_MS); // not processed yet, or OpenDota is busy
        }
      }
    } catch (e) {
      /* offline or the Worker is down: GRID's data stays as it is, and the next refresh retries */
    } finally {
      busy = false;
    }
    if (changed) api.onChange();
  };

  window.ODFallback = api;
})();
