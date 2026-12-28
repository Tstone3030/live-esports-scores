// OpenDota fallback for Dota 2. GRID stays the first choice. When GRID has nothing for a
// series long after it was due, or has a finished map with no player stats, the finished
// map(s) come from OpenDota instead: the Worker finds the series in OpenDota's recent pro
// matches and fetches each finished map once (the Worker keeps it, so it is one call per map,
// ever). Results are remembered in this browser too, so an open or reloaded match never asks
// again. Anything unclear (names, times, scores that disagree) leaves GRID's data as it is.
(function () {
  var H = window.ODOverlay.helpers;
  var WORKER = window.CONFIG.WORKER_URL;
  // OpenDota only takes over a map once it ended this long ago and GRID still has no player stats
  // for it. GRID runs about 5 minutes behind, so this leaves it that long plus a margin. GRID's own
  // stats always win the moment they appear, so a map filled early is replaced, never kept.
  var WAIT_MS = 6 * 60e3;
  var LIVE_RETRY_MS = 60e3; // a map OpenDota ended but hasn't finished processing: ask again each minute
  var LOOKAHEAD_MS = 60 * 60e3; // only look for series due within this long (an early start is possible)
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
  // GRID player id -> { acc: [OpenDota account ids], at }: the Steam accounts GRID links to each player.
  var K_STEAM = "gridSteam.v1";
  var steam = load(K_STEAM, {});
  var steamFlight = null; // the lookup under way, if any
  var STEAM_KEEP_MS = 7 * 86400e3, STEAM_NONE_MS = 86400e3;
  var steamFresh = function (e) { return !!e && Date.now() - e.at < (e.acc.length ? STEAM_KEEP_MS : STEAM_NONE_MS); };
  // OpenDota's account id is the 64-bit Steam id minus this. The numbers are too big for ordinary arithmetic.
  var STEAM_BASE = BigInt("76561197960265728");
  var odIds = {}; // ids of players shown under their OpenDota name -> their account id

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

  // When a map from OpenDota's recent pro matches really ended. Its start_time includes the draft
  // (about 15 minutes before the horn), so add that back or maps would look older than they are.
  var endOf = function (m) { return (m.start_time + m.duration + 15 * 60) * 1000; };
  var waited = function (endedAt) { return Date.now() - endedAt >= WAIT_MS; };

  // What is missing: "series" (GRID has no maps at all), "maps" (finished maps without player
  // stats) or false. The schedule only decides when to start looking, never what GRID may be missing.
  function need(series, st) {
    var due = Date.parse(series.startTimeScheduled);
    if (!due || Date.now() < due - LOOKAHEAD_MS) return false;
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

  // ---- Naming players the way GRID does ----
  // OpenDota names players by their account (a Steam name, or the name in its pro list); GRID uses its own names and ids,
  // and they can differ a lot. A map filled from OpenDota would then list the same person under another name, and the
  // combined Maps 1-2 tab would show them twice. So each OpenDota player is matched to a GRID player where we can:
  //  1. an account we have already seen play a map GRID has: the live feed lists each player's account and hero, and
  //     GRID's map lists the same players with heroes, so the two are paired by hero (kept for the series);
  //  2. the same hero in the same team on the GRID copy of this very map, when GRID lists its players there;
  //  3. the same hero on a different map GRID has the stats for: OpenDota's finished copy of that map lists the same
  //     accounts, so it pairs with GRID's players there the same way (GRID often lists no heroes on the map that needs
  //     filling, which is why the other maps are used);
  //  4. the same name as a GRID player of that team on any map;
  //  5. the one player left over on each side, when GRID lists exactly who played this map.
  // Whatever can't be matched keeps OpenDota's name.
  // Before any of those comes the exact match: GRID links each player to their Steam account(s), and OpenDota's
  // account id is the same number in another form (lookupSteam fetches them; the steps above cover players without).
  var K_ALIAS = "odAlias.v2"; // v1 could hold pairs of an OpenDota player with itself (see ownGame); those are ignored
  var aliases = load(K_ALIAS, {}); // series id -> { account id -> { id, name } }
  var heroKey = function (hid) { return heroes && heroes[hid] ? H.norm(heroes[hid]) : null; };
  var gridHero = function (p) { return p && p.character && p.character.name ? H.norm(p.character.name) : null; };

  // Pairs the players of one OpenDota row/match with one GRID team's players by hero. Only unambiguous pairs count.
  function pairByHero(odPlayers, gridPlayers) {
    var out = [];
    var count = function (list, key) { return list.filter(function (x) { return x.k === key; }).length; };
    var od = odPlayers.map(function (p) { return { p: p, k: heroKey(p.hero_id) }; }).filter(function (x) { return x.k; });
    var gr = (gridPlayers || []).map(function (p) { return { p: p, k: gridHero(p) }; }).filter(function (x) { return x.k; });
    od.forEach(function (o) {
      if (count(od, o.k) !== 1 || count(gr, o.k) !== 1) return;
      out.push({ od: o.p, grid: gr.filter(function (x) { return x.k === o.k; })[0].p });
    });
    return out;
  }

  // Learns accounts from the maps the live feed shows for a series, against GRID's players for the same map.
  function learn(series, st) {
    if (!heroes || !st || !window.ODOverlay.liveRows) return;
    var changed = false;
    // A game that was itself filled from OpenDota carries OpenDota's players and ids: pairing against it would pair
    // each player with itself. Only GRID's own games count.
    var ownGame = function (g) { return g && (g.teams || []).length && !(g.od && (g.od.fallback || g.od.noGridStats)); };
    var record = function (pr) {
      if (String(pr.grid.id) === String(pr.od.account_id)) return;
      var al = aliases[series.id] || (aliases[series.id] = {});
      var key = String(pr.od.account_id);
      if (!al[key] || al[key].id !== pr.grid.id || al[key].name !== pr.grid.name) { al[key] = { id: pr.grid.id, name: pr.grid.name }; changed = true; }
    };
    // Maps the live feed shows now.
    window.ODOverlay.liveRows(series.id).forEach(function (r) {
      var g = (st.games || [])[r.n - 1];
      if (!ownGame(g) || !r.g.players) return;
      var sd = H.sides((g.teams || []).map(function (t) { return t.name; }), r.g.team_name_radiant, r.g.team_name_dire);
      if (!sd) return;
      (g.teams || []).forEach(function (t, ti) {
        var odSide = r.g.players.filter(function (p) { return (p.team === 0) === (sd[ti] === "radiant") && p.account_id > 0; });
        pairByHero(odSide, t.players).forEach(record);
      });
    });
    // Maps OpenDota has finished (in play order), against GRID's players for the same map. Only when the kills agree.
    (seriesMatches[series.id] || []).forEach(function (id, j) {
      var m = matches[id], g = (st.games || [])[j];
      if (!m || !(m.players || []).length || !ownGame(g)) return;
      var sd = H.sides((g.teams || []).map(function (t) { return t.name; }), m.radiant_name, m.dire_name);
      if (!sd) return;
      var clash = (g.teams || []).some(function (t, ti) {
        var gk = typeof t.kills === "number" ? t.kills : t.score, ok = sd[ti] === "radiant" ? m.radiant_score : m.dire_score;
        return gk > 0 && ok != null && gk !== ok;
      });
      if (clash) return;
      (g.teams || []).forEach(function (t, ti) {
        var odSide = m.players.filter(function (p) { return !!p.isRadiant === (sd[ti] === "radiant") && p.account_id > 0; });
        pairByHero(odSide, t.players).forEach(record);
      });
    });
    if (changed) {
      var ids = Object.keys(aliases);
      while (ids.length > 30) delete aliases[ids.shift()];
      save(K_ALIAS, aliases);
    }
  }

  // Every GRID player of one team across the series, to match by name.
  function rosterOf(st, teamId) {
    var seen = {}, out = [];
    var add = function (p) { if (p && p.id != null && p.name && !seen[p.id]) { seen[p.id] = 1; out.push({ id: p.id, name: p.name }); } };
    // GRID's list query sends teams without a players field, so every one of these may be missing.
    var playersOf = function (teams) { var t = (teams || []).filter(function (x) { return x && x.id === teamId; })[0]; return (t && t.players) || []; };
    playersOf(st.teams).forEach(add);
    (st.games || []).forEach(function (g) { playersOf(g && g.teams).forEach(add); });
    return out;
  }

  // For each OpenDota player of one team: the GRID player it is, or null. Nobody is matched twice.
  function nameWith(series, st, g, teamIdx, odPlayers) {
    if (!st || !g) return odPlayers.map(function () { return null; });
    var gt = (g.teams || [])[teamIdx];
    if (!gt) return odPlayers.map(function () { return null; });
    var al = aliases[series.id] || {}, used = {}, res = odPlayers.map(function () { return null; });
    var take = function (i, who) { if (who && who.id != null && !used[who.id] && !res[i]) { used[who.id] = 1; res[i] = who; } };
    var roster = rosterOf(st, gt.id);
    var accountsOf = function (id) { var e = steam[String(id)]; return (e && e.acc) || []; };
    odPlayers.forEach(function (p, i) {
      if (!(p.account_id > 0)) return;
      var hit = roster.filter(function (x) { return accountsOf(x.id).indexOf(String(p.account_id)) >= 0; });
      if (hit.length === 1) take(i, hit[0]);
    });
    odPlayers.forEach(function (p, i) { if (p.account_id > 0 && al[String(p.account_id)]) take(i, al[String(p.account_id)]); });
    pairByHero(odPlayers, gt.players).forEach(function (pr) { var i = odPlayers.indexOf(pr.od); if (i >= 0) take(i, { id: pr.grid.id, name: pr.grid.name }); });
    odPlayers.forEach(function (p, i) {
      if (res[i]) return;
      var nm = (p.name || "").trim() || p.personaname || "";
      var hit = roster.filter(function (x) { return !used[x.id] && (H.exact(x.name, nm) || H.exact(x.name, p.personaname || "")); });
      if (hit.length === 1) take(i, hit[0]);
    });
    // One left on each side, and GRID lists exactly who played this map: they are each other.
    var left = res.map(function (r, i) { return r ? -1 : i; }).filter(function (i) { return i >= 0; });
    var here = {};
    odPlayers.forEach(function (p) { here[String(p.account_id)] = 1; });
    // A GRID player whose known accounts (from Steam links or seen earlier) are all missing from this map didn't play it (a stand-in took their
    // place, even if GRID's list for the map still names them), so they can't be who is left over.
    var absent = function (id) {
      var accs = accountsOf(id).concat(Object.keys(al).filter(function (acc) { return String(al[acc].id) === String(id); }));
      return accs.length > 0 && accs.every(function (acc) { return !here[acc]; });
    };
    var avail = (gt.players || []).filter(function (x) { return x && x.id != null && x.name && !used[x.id] && !absent(x.id); });
    if (left.length === 1 && avail.length === 1) take(left[0], { id: avail[0].id, name: avail[0].name });
    return res;
  }
  function toPlayer(p, i) {
    if (p.account_id > 0) odIds[pid(p)] = String(p.account_id);
    return {
      id: pid(p), name: (p.name || "").trim() || p.personaname || "Player " + (i + 1),
      kills: p.kills, deaths: p.deaths, killAssistsGiven: p.assists, netWorth: p.net_worth, experiencePoints: p.total_xp,
      character: { name: (heroes && heroes[p.hero_id]) || null }, alive: null,
    };
  }

  // One finished OpenDota map as a GRID-shaped game, or null when its teams don't line up.
  function toGame(series, m, n, baseTeams, grid) {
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
        var ods = m.players.filter(function (p) { return !!p.isRadiant === rad; });
        var who = null;
        // Naming is a nicety: whatever goes wrong, the players keep OpenDota's names and the page still draws.
        if (grid) { try { who = nameWith(series, grid.st, grid.g, i, ods); } catch (e) { console.error("naming failed:", e); who = null; } }
        return Object.assign({}, t, {
          score: kills, kills: kills, won: m.radiant_win === rad,
          players: ods.map(function (p, k) {
            var out = toPlayer(p, k);
            if (who && who[k]) { out.id = who[k].id; out.name = who[k].name; }
            return out;
          }),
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
    try { learn(series, st); } catch (e) { /* naming only */ }
    var kind = need(series, st);
    if (!kind) return st;
    var ids = (seriesMatches[series.id] || []).filter(function (id) { return matches[id]; });
    if (!ids.length) return st;
    var ms = ids.map(function (id) { return matches[id]; });

    if (kind === "series") {
      var ready = 0; // maps in play order that have waited long enough; stop at the first that hasn't
      while (ready < ms.length && waited(endOf(ms[ready]))) ready++;
      ms = ms.slice(0, ready);
      if (!ms.length) return st;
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
      if (!g.finished || !gameNoStats(g)) return;
      var known = window.ODOverlay.knownMatches(series.id).filter(function (k) { return k.n === i + 1 && matches[k.matchId]; })[0];
      var m = known ? matches[known.matchId] : ms[i];
      if (!m || !waited(known ? known.endedAt : endOf(m))) return;
      var cand = toGame(series, m, i + 1, (g.teams || []).map(function (t) { return { id: t.id, name: t.name }; }), { st: st, g: g });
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

  // A map OpenDota ended during a live series while GRID still has zeros (or hasn't finished it):
  // fill its players from OpenDota's match, using the match id the live feed gave us.
  api.fillEnded = function (series, st) {
    if (!st || !heroes || st.finished) return st;
    try { learn(series, st); } catch (e) { /* naming only */ }
    var out = null;
    var filled = [];
    (st.games || []).forEach(function (g, i) {
      var o = g.od;
      if (!o || !o.ended || !o.matchId || o.fallback || !gameNoStats(g) || !matches[o.matchId] || !waited(o.endedAt || 0)) return;
      var cand = toGame(series, matches[o.matchId], i + 1, (g.teams || []).map(function (t) { return { id: t.id, name: t.name }; }), { st: st, g: g });
      if (!cand) return;
      out = out || Object.assign({}, st, { games: st.games.slice() });
      out.games[i] = Object.assign({}, g, {
        teams: g.teams.map(function (t, j) { return Object.assign({}, t, { players: cand.teams[j].players, score: Math.max(t.score || 0, cand.teams[j].score), kills: Math.max(t.kills || 0, cand.teams[j].kills) }); }),
        od: Object.assign({}, o, { fallback: true }),
      });
      filled.push(i + 1);
    });
    if (!out) return st;
    var started = out.games.filter(function (g) { return g.started; });
    if (started.length && started.every(function (g) { return g.od && g.od.fallback; })) {
      var tot = totals(started, st.teams.map(function (t) { return t.id; }));
      out.teams = st.teams.map(function (t, i) { return Object.assign({}, t, { players: tot[i] }); });
    }
    out.od = Object.assign({}, st.od, { fallback: true, maps: (st.od && st.od.maps || []).concat(filled) });
    return out;
  };

  async function get(path) {
    var res = await fetch(WORKER + path);
    return { status: res.status, json: res.status === 200 || res.status === 202 ? await res.json() : null };
  }

  // Asks the Worker for the Steam accounts of the players in any series that has a map to fill from OpenDota.
  // Only an open match lists its players, so list cards ask for nothing. Never holds up the fill itself.
  async function lookupSteam(rows) {
    var ids = [];
    rows.forEach(function (r) {
      if (!r.st) return; // GRID lists no players for it
      var games = r.st.games || [];
      var ended = window.ODOverlay.knownMatches(r.s.id).some(function (k) { var g = games[k.n - 1]; return !g || !g.finished || gameNoStats(g); });
      if (!ended && need(r.s, r.st) !== "maps") return;
      (r.st.teams || []).concat.apply(r.st.teams || [], games.map(function (g) { return g.teams || []; })).forEach(function (t) {
        (t.players || []).forEach(function (p) {
          var id = String(p.id);
          if (/^\d{1,9}$/.test(id) && !steamFresh(steam[id]) && ids.indexOf(id) < 0 && ids.length < 20) ids.push(id);
        });
      });
    });
    await fetchSteam(ids);
  }

  // Fetches and keeps the accounts of these GRID players. True when it learned some.
  async function fetchSteam(ids) {
    var learned = false;
    while (steamFlight) learned = (await steamFlight) || learned; // one lookup at a time
    // A player still shown under an OpenDota name carries an account id, not a GRID one: nothing to ask GRID about.
    ids = ids.filter(function (id) { return /^\d{1,9}$/.test(id) && !odIds[id] && !steamFresh(steam[id]); }).slice(0, 20);
    if (!ids.length || retryAt.get("steam") > Date.now()) return learned;
    steamFlight = askSteam(ids);
    var changed = await steamFlight;
    if (changed) api.onChange();
    return changed || learned;
  }

  async function askSteam(ids) {
    var changed = false;
    try {
      var res = await get("/grid/steam?ids=" + ids.join(","));
      var players = (res.json && res.json.players) || {};
      Object.keys(players).forEach(function (id) {
        var acc = players[id].map(function (s) { return String(BigInt(s) - STEAM_BASE); });
        steam[id] = { acc: acc, at: Date.now() };
        if (acc.length) changed = true;
      });
      var keys = Object.keys(steam).sort(function (a, b) { return steam[a].at - steam[b].at; });
      while (keys.length > 600) delete steam[keys.shift()]; // oldest first
      save(K_STEAM, steam);
      if (ids.some(function (id) { return !players[id]; })) retryAt.set("steam", Date.now() + RETRY_MS);
    } catch (e) {
      retryAt.set("steam", Date.now() + RETRY_MS); // the other ways of matching names still work
    } finally {
      steamFlight = null;
    }
    return changed;
  }

  // GRID sometimes sends a Dota 2 map as a placeholder: whole team rosters, no heroes, every stat zero. Those aren't
  // the players in the map, so show the ones OpenDota's live feed lists instead (no stats: dashes), or nobody when it
  // has no game, and keep the map out of the series totals. A map with any hero or stat is left exactly as GRID sent it,
  // however many players it lists, so a substitute always shows. Runs after the fills, on what is about to be shown.
  function isPlaceholder(g) {
    if (!g.started || (g.od && g.od.fallback)) return false;
    var ps = (g.teams || []).reduce(function (a, t) { return a.concat(t.players || []); }, []);
    return ps.length > 0 && ps.every(function (p) { return !(p.character && p.character.name) && !p.kills && !p.deaths && !p.killAssistsGiven && !p.netWorth; });
  }

  var heroFlight = false;
  async function loadHeroes() {
    if (heroes || heroFlight || retryAt.get("heroes") > Date.now()) return;
    heroFlight = true;
    try {
      var h = await get("/opendota/heroes");
      if (h.json) { heroes = h.json; save(K_HEROES, { at: Date.now(), map: heroes }); api.onChange(); }
      else retryAt.set("heroes", Date.now() + RETRY_MS);
    } catch (e) {
      retryAt.set("heroes", Date.now() + RETRY_MS);
    } finally {
      heroFlight = false;
    }
  }

  // The players of one side of a live-feed game, as GRID-shaped rows with no stats.
  function lineup(series, st, g, teamIdx, row, side) {
    var od = (row.players || []).filter(function (p) { return p.team === (side === "radiant" ? 0 : 1); });
    var who = nameWith(series, st, g, teamIdx, od);
    return od.map(function (p, i) {
      if (p.account_id > 0) odIds[pid(p)] = String(p.account_id); // so roles can be looked up
      return {
        id: pid(p), name: (who[i] && who[i].name) || (p.name || "").trim() || p.personaname || "Player " + (i + 1),
        kills: null, deaths: null, killAssistsGiven: null, netWorth: null, experiencePoints: null,
        character: { name: (heroes && heroes[p.hero_id]) || null }, alive: null,
      };
    });
  }

  api.placeholders = function (series, st) {
    if (!st || !(st.games || []).some(isPlaceholder)) return st;
    var rows = window.ODOverlay.liveRows(series.id);
    var ask = [];
    var games = st.games.map(function (g, i) {
      if (!isPlaceholder(g)) return g;
      var row = rows.filter(function (r) { return r.n === i + 1; }).pop();
      var sides = row && H.sides((g.teams || []).map(function (t) { return t.name; }), row.g.team_name_radiant, row.g.team_name_dire);
      if (sides) {
        loadHeroes();
        g.teams.forEach(function (t) { (t.players || []).forEach(function (p) { ask.push(String(p.id)); }); });
      }
      var teams = (g.teams || []).map(function (t, j) { return Object.assign({}, t, { players: sides ? lineup(series, st, g, j, row.g, sides[j]) : [] }); });
      var listed = teams.some(function (t) { return t.players.length; });
      return Object.assign({}, g, { teams: teams, ph: listed ? "lineup" : "none" });
    });
    if (ask.length) fetchSteam(ask); // GRID names for the lineup are matched by Steam account
    var real = games.filter(function (g) { return g.started && !g.ph; });
    var tot = totals(real, (st.teams || []).map(function (t) { return t.id; }));
    return Object.assign({}, st, { games: games, teams: (st.teams || []).map(function (t, i) { return Object.assign({}, t, { players: tot[i] }); }) });
  };

  // Called with the Dota 2 rows on screen: [{ s, st }]. Looks only when something needs it.
  api.consider = async function (rows) {
    lookupSteam(rows);
    var todo = rows.filter(function (r) {
      if (!need(r.s, r.st)) return false;
      var d = api.apply(r.s, r.st); // a series already completed from saved maps needs no new look
      return !(d !== r.st && d && d.finished);
    });
    // Maps OpenDota ended while we watched, that GRID still has no stats for: fetch by match id.
    var live = [];
    rows.forEach(function (r) {
      window.ODOverlay.knownMatches(r.s.id).forEach(function (k) {
        var g = r.st && r.st.games && r.st.games[k.n - 1];
        if (matches[k.matchId] || !waited(k.endedAt) || retryAt.get(k.matchId) > Date.now()) return;
        if (g && g.finished && !gameNoStats(g)) return; // GRID has it: nothing to fill
        live.push(k.matchId);
      });
    });
    if ((!todo.length && !live.length) || busy) return;
    busy = true;
    var changed = false;
    try {
      if (!heroes && !(retryAt.get("heroes") > Date.now())) {
        var h = await get("/opendota/heroes");
        if (h.json) { heroes = h.json; save(K_HEROES, { at: Date.now(), map: heroes }); changed = true; }
        else retryAt.set("heroes", Date.now() + RETRY_MS); // e.g. the Worker hasn't been updated yet
      }
      if (!heroes) return; // hero names are needed to show a map
      for (var lid of live) {
        var lm = await get("/opendota/match/" + lid);
        if (lm.status === 200 && lm.json) { remember(lm.json); changed = true; }
        else retryAt.set(lid, Date.now() + LIVE_RETRY_MS);
      }
      if (todo.length && Date.now() - proAt > PRO_REFRESH_MS && !(retryAt.get("pro") > Date.now())) {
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

  // The OpenDota accounts known for a player on screen (a GRID id, or an OpenDota one). Used for role ordering.
  api.accounts = function (id) {
    var e = steam[String(id)];
    if (e && e.acc.length) return e.acc;
    return odIds[String(id)] ? [odIds[String(id)]] : [];
  };
  api.ensureAccounts = fetchSteam;

  window.ODFallback = api;
})();
