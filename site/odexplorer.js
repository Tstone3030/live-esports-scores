// OpenDota explorer. Talks to OpenDota directly from the browser (free tier), never through the Worker.
(function () {
  "use strict";
  var API = "https://api.opendota.com/api";
  var FREE_PER_MIN = 60;
  var MAX_ROWS = 500, MAX_CHILDREN = 200;
  var $ = function (id) { return document.getElementById(id); };

  // Used if the endpoint list can't be loaded, so the presets still work.
  var FALLBACK = [
    { path: "/live", tag: "live", summary: "Top currently ongoing live games", params: [] },
    { path: "/proMatches", tag: "pro matches", summary: "Get list of pro matches", params: [
      { name: "less_than_match_id", in: "query", description: "Get matches with a match ID lower than this value", schema: { type: "integer" } }] },
    { path: "/leagues", tag: "leagues", summary: "Get league data", params: [] },
    { path: "/leagues/{league_id}/matches", tag: "leagues", summary: "Get matches associated with a league", params: [
      { name: "league_id", in: "path", required: true, description: "League ID", schema: { type: "integer" } }] },
    { path: "/teams", tag: "teams", summary: "Get team data", params: [] },
    { path: "/teams/{team_id}/matches", tag: "teams", summary: "Get matches for a team", params: [
      { name: "team_id", in: "path", required: true, description: "Team ID", schema: { type: "integer" } }] },
    { path: "/proPlayers", tag: "pro players", summary: "Get list of pro players", params: [] },
    { path: "/explorer", tag: "explorer", summary: "Submit arbitrary SQL queries to the database", params: [
      { name: "sql", in: "query", description: "The PostgreSQL query", schema: { type: "string" } }] }
  ];

  var SAMPLE_SQL = "SELECT match_id, leagueid, radiant_win, duration, start_time\nFROM matches\nWHERE leagueid > 0\nORDER BY match_id DESC\nLIMIT 20";
  var TAG_ORDER = ["live", "pro matches", "leagues", "teams", "pro players", "explorer"];

  var endpoints = [], current = null, lastData = null, lastText = "", view = "table";
  var sortKey = null, sortDir = 1, callTimes = [], totalCalls = 0;

  function el(tag, props, kids) {
    var n = document.createElement(tag);
    if (props) Object.keys(props).forEach(function (k) {
      if (k === "text") n.textContent = props[k]; else if (k === "class") n.className = props[k]; else n.setAttribute(k, props[k]);
    });
    (kids || []).forEach(function (c) { n.appendChild(c); });
    return n;
  }
  function say(msg, bad) { var s = $("statusline"); s.textContent = msg; s.className = bad ? "bad" : ""; }

  // ---- endpoint list ----
  function resolve(spec, p) {
    if (p && p.$ref) {
      var name = p.$ref.split("/").pop();
      return (spec.components && spec.components.parameters && spec.components.parameters[name]) || null;
    }
    return p;
  }
  function parseSpec(spec) {
    var out = [];
    Object.keys(spec.paths || {}).forEach(function (path) {
      var g = spec.paths[path].get;
      if (!g) return;
      var shared = (spec.paths[path].parameters || []);
      var ps = shared.concat(g.parameters || []).map(function (p) { return resolve(spec, p); }).filter(Boolean);
      out.push({ path: path, tag: (g.tags && g.tags[0]) || "other", summary: g.summary || g.description || "", params: ps });
    });
    return out;
  }
  function loadEndpoints() {
    return fetch(API).then(function (r) { if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); })
      .then(function (spec) { var e = parseSpec(spec); if (!e.length) throw new Error("empty"); return e; })
      .catch(function () { say("Couldn't load OpenDota's endpoint list, using a short built-in one.", true); return FALLBACK; });
  }
  function sortedTags(list) {
    var tags = [];
    list.forEach(function (e) { if (tags.indexOf(e.tag) < 0) tags.push(e.tag); });
    return tags.sort(function (a, b) {
      var ia = TAG_ORDER.indexOf(a), ib = TAG_ORDER.indexOf(b);
      if (ia < 0) ia = 99; if (ib < 0) ib = 99;
      return ia - ib || a.localeCompare(b);
    });
  }
  function fillSelect(filter) {
    var sel = $("ep"), keep = current ? current.path : null, q = (filter || "").toLowerCase();
    sel.textContent = "";
    var list = endpoints.filter(function (e) { return !q || (e.path + " " + e.tag + " " + e.summary).toLowerCase().indexOf(q) >= 0; });
    sortedTags(list).forEach(function (t) {
      var g = el("optgroup", { label: t });
      list.filter(function (e) { return e.tag === t; }).forEach(function (e) {
        var o = el("option", { value: e.path, text: e.path }); g.appendChild(o);
      });
      sel.appendChild(g);
    });
    if (keep && list.some(function (e) { return e.path === keep; })) sel.value = keep;
    if (sel.value) pick(sel.value);
  }
  function byPath(p) { return endpoints.filter(function (e) { return e.path === p; })[0]; }

  // ---- parameter form ----
  function pick(path) {
    current = byPath(path);
    if (!current) return;
    $("desc").textContent = current.summary;
    var box = $("params"); box.textContent = "";
    current.params.forEach(function (p) {
      var isSql = p.name === "sql";
      var sch = p.schema || {};
      var input;
      if (isSql) {
        input = el("textarea", { rows: "5", "data-p": p.name, placeholder: "SELECT ..." });
      } else if (sch.enum) {
        input = el("select", { "data-p": p.name });
        input.appendChild(el("option", { value: "", text: "(any)" }));
        sch.enum.forEach(function (v) { input.appendChild(el("option", { value: String(v), text: String(v) })); });
      } else {
        input = el("input", { "data-p": p.name, type: "text", placeholder: sch.type || "" });
      }
      var label = el("label", { class: "param" + (isSql ? " wide" : "") }, [
        el("span", { text: p.name + " " }, p.required ? [el("span", { class: "req", text: "*" })] : []),
        input,
        el("span", { text: p.description || "" })
      ]);
      box.appendChild(label);
      if (isSql) {
        var sample = el("button", { type: "button", text: "Insert sample query" });
        sample.onclick = function () { input.value = SAMPLE_SQL; };
        box.appendChild(sample);
      }
    });
  }
  function setParam(name, value) {
    var n = $("params").querySelector('[data-p="' + name + '"]');
    if (n) n.value = value;
    return n;
  }
  function buildUrl() {
    if (!current) return null;
    var path = current.path, qs = [], missing = [];
    current.params.forEach(function (p) {
      var n = $("params").querySelector('[data-p="' + p.name + '"]');
      var v = n ? n.value.trim() : "";
      if (p.in === "path") {
        if (!v) missing.push(p.name); else path = path.replace("{" + p.name + "}", encodeURIComponent(v));
      } else if (v) qs.push(encodeURIComponent(p.name) + "=" + encodeURIComponent(v));
    });
    if (missing.length) return { missing: missing };
    return { url: API + path + (qs.length ? "?" + qs.join("&") : "") };
  }

  // ---- running ----
  function noteCall() {
    var now = Date.now();
    callTimes = callTimes.filter(function (t) { return now - t < 60000; });
    callTimes.push(now); totalCalls++;
    $("calls").textContent = totalCalls + " call" + (totalCalls === 1 ? "" : "s") + " this visit, " + callTimes.length + " in the last minute (free limit " + FREE_PER_MIN + ")";
  }
  function run(transform) {
    var b = buildUrl();
    if (!b) { say("Choose an endpoint first.", true); return; }
    if (b.missing) { say("Fill in: " + b.missing.join(", "), true); var n = $("params").querySelector('[data-p="' + b.missing[0] + '"]'); if (n) n.focus(); return; }
    var now = Date.now();
    if (callTimes.filter(function (t) { return now - t < 60000; }).length >= FREE_PER_MIN - 5) {
      say("Close to OpenDota's free limit of " + FREE_PER_MIN + " calls a minute. Wait a few seconds and run again.", true); return;
    }
    say("Loading " + b.url + " ..."); $("run").disabled = true;
    var t0 = performance.now();
    noteCall();
    fetch(b.url).then(function (r) {
      return r.text().then(function (text) { return { r: r, text: text }; });
    }).then(function (x) {
      var ms = Math.round(performance.now() - t0);
      if (x.r.status === 429) { var ra = x.r.headers.get("Retry-After"); say("OpenDota says slow down (HTTP 429)" + (ra ? ", retry in " + ra + "s" : "") + ".", true); return; }
      var data;
      try { data = JSON.parse(x.text); } catch (e) { say("HTTP " + x.r.status + " in " + ms + " ms, the reply wasn't JSON: " + x.text.slice(0, 200), true); return; }
      if (!x.r.ok) { say("HTTP " + x.r.status + " in " + ms + " ms: " + (data && (data.error || data.err) || x.text.slice(0, 200)), true); return; }
      if (transform) data = transform(data);
      show(data, ms, x.text.length);
    }).catch(function (e) { say("Request failed: " + e.message, true); })
      .then(function () { $("run").disabled = false; });
  }

  // ---- results ----
  function rowsOf(data) {
    if (Array.isArray(data)) return data;
    if (data && Array.isArray(data.rows)) return data.rows;
    return null;
  }
  function show(data, ms, bytes) {
    lastData = data;
    lastText = JSON.stringify(data, null, 2);
    var rows = rowsOf(data);
    var n = rows ? rows.length : Object.keys(data || {}).length;
    say("OK in " + ms + " ms, " + (bytes >= 1024 ? Math.round(bytes / 1024) + " KB" : bytes + " B") + (rows ? ", " + n + " row" + (n === 1 ? "" : "s") : ""));
    $("copyjson").disabled = false;
    $("viewbar").hidden = false; $("out").hidden = false;
    sortKey = null; $("filter").value = "";
    var tableable = rows && rows.length && typeof rows[0] === "object" && rows[0] !== null && !Array.isArray(rows[0]);
    $("vtable").disabled = !tableable;
    view = tableable ? "table" : "json";
    render();
  }
  function isTime(k, v) { return typeof v === "number" && v > 1e9 && v < 4e9 && /time|_at$|date/i.test(k); }
  function fmt(k, v) {
    if (v === null || v === undefined) return "";
    if (isTime(k, v)) return new Date(v * 1000).toLocaleString();
    if (typeof v === "object") return JSON.stringify(v);
    return String(v);
  }
  function render() {
    $("vtable").className = view === "table" ? "on" : "";
    $("vjson").className = view === "json" ? "on" : "";
    var out = $("out"), f = $("filter").value.trim().toLowerCase();
    out.textContent = "";
    if (view === "table") renderTable(out, f); else renderJson(out, f);
  }
  function renderTable(out, f) {
    var rows = rowsOf(lastData).slice();
    var cols = [];
    rows.slice(0, 50).forEach(function (r) { Object.keys(r).forEach(function (k) { if (cols.indexOf(k) < 0) cols.push(k); }); });
    cols = cols.slice(0, 16);
    if (f) rows = rows.filter(function (r) { return cols.some(function (c) { return fmt(c, r[c]).toLowerCase().indexOf(f) >= 0; }); });
    if (sortKey) rows.sort(function (a, b) {
      var x = a[sortKey], y = b[sortKey];
      if (x === y) return 0; if (x === null || x === undefined) return 1; if (y === null || y === undefined) return -1;
      return (x > y ? 1 : -1) * sortDir;
    });
    var head = el("tr");
    cols.forEach(function (c) {
      var th = el("th", { text: c + (sortKey === c ? (sortDir > 0 ? " ▲" : " ▼") : ""), title: "Sort by " + c });
      th.onclick = function () { if (sortKey === c) sortDir = -sortDir; else { sortKey = c; sortDir = 1; } render(); };
      head.appendChild(th);
    });
    var body = el("tbody");
    rows.slice(0, MAX_ROWS).forEach(function (r) {
      var tr = el("tr");
      cols.forEach(function (c) {
        var td = el("td", { text: fmt(c, r[c]) });
        if (r[c] !== null && typeof r[c] === "object") td.title = JSON.stringify(r[c]);
        else if (isTime(c, r[c])) td.title = String(r[c]);
        tr.appendChild(td);
      });
      body.appendChild(tr);
    });
    out.appendChild(el("table", null, [el("thead", null, [head]), body]));
    if (rows.length > MAX_ROWS) out.appendChild(el("p", { class: "more", text: "Showing the first " + MAX_ROWS + " of " + rows.length + " rows. Use the filter to narrow it down." }));
    if (!rows.length) out.appendChild(el("p", { class: "more", text: "No rows match." }));
  }
  function leaf(k, v) {
    var s = typeof v === "string";
    var line = el("div", { class: "leaf" }, [el("span", { class: "k", text: k + ": " }), el("span", { class: s ? "s" : "", text: s ? JSON.stringify(v) : String(v) })]);
    return line;
  }
  function tree(k, v, depth) {
    if (v === null || typeof v !== "object") return leaf(k, v);
    var keys = Object.keys(v), arr = Array.isArray(v);
    var d = el("details", depth < 1 ? { open: "" } : {});
    d.appendChild(el("summary", null, [el("span", { class: "k", text: k + " " }), el("span", { text: arr ? "[" + keys.length + "]" : "{" + keys.length + "}" })]));
    keys.slice(0, MAX_CHILDREN).forEach(function (c) { d.appendChild(tree(arr ? "[" + c + "]" : c, v[c], depth + 1)); });
    if (keys.length > MAX_CHILDREN) d.appendChild(el("div", { class: "more", text: (keys.length - MAX_CHILDREN) + " more not shown. Use Copy JSON for everything." }));
    return d;
  }
  function flatten(v, path, acc) {
    if (acc.length > 2000) return acc;
    if (v === null || typeof v !== "object") { acc.push(path + ": " + (typeof v === "string" ? JSON.stringify(v) : String(v))); return acc; }
    Object.keys(v).forEach(function (k) { flatten(v[k], path ? path + (Array.isArray(v) ? "[" + k + "]" : "." + k) : (Array.isArray(v) ? "[" + k + "]" : k), acc); });
    return acc;
  }
  function renderJson(out, f) {
    if (!f) { out.appendChild(tree("result", lastData, 0)); return; }
    var hits = flatten(lastData, "", []).filter(function (l) { return l.toLowerCase().indexOf(f) >= 0; });
    var pre = el("pre", { class: "flat" });
    pre.textContent = hits.slice(0, 500).join("\n") || "No matches.";
    out.appendChild(pre);
  }

  // ---- presets ----
  var PRESETS = [
    { label: "Live pro games", path: "/live", run: true, transform: function (d) { return Array.isArray(d) ? d.filter(function (g) { return g.league_id > 0; }) : d; } },
    { label: "Recent pro matches", path: "/proMatches", run: true },
    { label: "Leagues", path: "/leagues", run: true },
    { label: "Matches in a league", path: "/leagues/{league_id}/matches", focus: "league_id" },
    { label: "Teams", path: "/teams", run: true },
    { label: "A team's matches", path: "/teams/{team_id}/matches", focus: "team_id" },
    { label: "Pro players", path: "/proPlayers", run: true },
    { label: "SQL", path: "/explorer", sql: true }
  ];
  function buildPresets() {
    var row = $("presets");
    PRESETS.forEach(function (p) {
      var b = el("button", { type: "button", text: p.label });
      b.onclick = function () {
        $("search").value = ""; fillSelect("");
        $("ep").value = p.path; pick(p.path);
        if (p.sql) { setParam("sql", SAMPLE_SQL); }
        if (p.focus) { var n = setParam(p.focus, ""); if (n) n.focus(); say("Enter a " + p.focus.replace("_", " ") + " and press Run."); }
        if (p.run) run(p.transform);
      };
      row.appendChild(b);
    });
  }

  function copy(text, what) {
    function done() { say("Copied " + what + "."); }
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, function () { say("Couldn't copy.", true); });
    else say("Copy isn't available in this browser.", true);
  }

  function init() {
    buildPresets();
    $("run").onclick = function () { run(); };
    $("ep").onchange = function () { pick($("ep").value); };
    $("search").oninput = function () { fillSelect($("search").value); };
    $("copyurl").onclick = function () { var b = buildUrl(); if (b && b.url) copy(b.url, "URL"); else say("Fill in the required fields first.", true); };
    $("copyjson").onclick = function () { copy(lastText, "JSON"); };
    $("vtable").onclick = function () { view = "table"; render(); };
    $("vjson").onclick = function () { view = "json"; render(); };
    $("filter").oninput = render;
    loadEndpoints().then(function (list) { endpoints = list; fillSelect(""); });
  }
  init();
})();
