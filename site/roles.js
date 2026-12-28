// Dota 2: orders each team's players by role: Carry, Mid, Offlaner, Soft support, Hard support.
// Dev site only for now. A player's usual role comes from their recent tournament games on OpenDota
// (worked out by the Worker); the list below overrides it.

// ---- Set a player's role by hand here when the order is wrong ----
// Player name as the boxscore shows it (capitals don't matter) : 1 Carry, 2 Mid, 3 Offlaner, 4 Soft support, 5 Hard support
window.DOTA_ROLES = {
  // "shigetsu": 1,
};

(function () {
  var on = !!(window.CONFIG && window.CONFIG.ENV === "dev");
  var KEY = "dotaRoles.v1", KEEP_MS = 86400e3, RETRY_MS = 5 * 60e3;
  var load = function () { try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch (e) { return {}; } };
  var roles = load(); // OpenDota account id -> { w: [share of games in roles 1..5] or [], at }
  var busy = false, retryAt = 0;

  var manualFor = function (name) {
    var list = window.DOTA_ROLES || {}, want = String(name || "").toLowerCase();
    var key = Object.keys(list).filter(function (k) { return k.toLowerCase() === want; })[0];
    var r = key ? Number(list[key]) : 0;
    return r >= 1 && r <= 5 ? r : 0;
  };

  // What we know about one player: a share for each of the five roles, or null.
  function sharesOf(p) {
    var m = manualFor(p.name);
    if (m) return [1, 2, 3, 4, 5].map(function (r) { return r === m ? 10 : 0; }); // a hand-set role beats any history
    var sum = null;
    window.ODFallback.accounts(p.id).forEach(function (acc) {
      var e = roles[acc];
      if (e && e.w.length) sum = (sum || [0, 0, 0, 0, 0]).map(function (v, i) { return v + e.w[i]; });
    });
    if (!sum) return null;
    var total = sum.reduce(function (a, b) { return a + b; }, 0);
    return sum.map(function (v) { return v / total; });
  }

  function permutations(n, taken) {
    if (!n) return [[]];
    var out = [];
    for (var s = 0; s < 5; s++) {
      if (taken[s]) continue;
      taken[s] = 1;
      permutations(n - 1, taken).forEach(function (rest) { out.push([s].concat(rest)); });
      taken[s] = 0;
    }
    return out;
  }

  // players: one team, already in the fallback order (by kills). Returns them in role order, or unchanged when
  // nothing is known about any of them.
  function order(players) {
    if (!on) return players;
    var shares = players.map(sharesOf);
    if (!shares.some(Boolean)) return players;
    var farm = players.map(function (p) { return p.netWorth || 0; });
    var top = Math.max.apply(null, farm.concat(1));
    var slot;
    if (players.length <= 5) {
      // Five different roles per team: the arrangement that best fits everyone's history. Players with none take
      // what's left, the richer one in the earlier role.
      var best = -Infinity;
      permutations(players.length, [0, 0, 0, 0, 0]).forEach(function (pick) {
        var score = pick.reduce(function (a, s, i) { return a + (shares[i] ? shares[i][s] : 0) - 1e-6 * s * (farm[i] / top); }, 0);
        if (score > best) { best = score; slot = pick; }
      });
    } else {
      // Combined maps with a stand-in list more than five: order by each one's own most common role.
      slot = shares.map(function (w) { return w ? w.indexOf(Math.max.apply(null, w)) : 5; });
    }
    return players.map(function (p, i) { return { p: p, s: slot[i], i: i }; })
      .sort(function (a, b) { return a.s - b.s || a.i - b.i; })
      .map(function (x) { return x.p; });
  }

  // Looks up whatever isn't known yet for the players of the open match. onChange redraws it.
  async function consider(st) {
    if (!on || !st || busy || retryAt > Date.now()) return;
    var ids = [];
    var teams = (st.teams || []).concat.apply(st.teams || [], (st.games || []).map(function (g) { return g.teams || []; }));
    teams.forEach(function (t) { (t.players || []).forEach(function (p) { if (ids.indexOf(String(p.id)) < 0) ids.push(String(p.id)); }); });
    if (!ids.length) return;
    busy = true;
    var changed = false;
    try {
      changed = await window.ODFallback.ensureAccounts(ids);
      var want = [];
      ids.forEach(function (id) {
        window.ODFallback.accounts(id).forEach(function (acc) {
          var e = roles[acc];
          if ((!e || Date.now() - e.at > KEEP_MS) && want.indexOf(acc) < 0 && want.length < 20) want.push(acc);
        });
      });
      if (want.length) {
        var res = await fetch(window.CONFIG.WORKER_URL + "/opendota/roles?ids=" + want.join(","));
        if (!res.ok) throw new Error("roles " + res.status);
        var got = (await res.json()).players || {};
        Object.keys(got).forEach(function (acc) { roles[acc] = { w: got[acc], at: Date.now() }; changed = true; });
        if (want.some(function (acc) { return !got[acc]; })) retryAt = Date.now() + RETRY_MS;
        var keys = Object.keys(roles).sort(function (a, b) { return roles[a].at - roles[b].at; });
        while (keys.length > 600) delete roles[keys.shift()];
        try { localStorage.setItem(KEY, JSON.stringify(roles)); } catch (e) { /* full or blocked */ }
      }
    } catch (e) {
      retryAt = Date.now() + RETRY_MS; // the table stays in its usual order
    } finally {
      busy = false;
    }
    if (changed) api.onChange();
  }

  var api = { order: order, consider: consider, onChange: function () {} };
  window.DotaRoles = api;
})();
