// Cito explorer (admin only). Every call goes through the Worker's /admin/cito route, which checks the
// admin token and holds the Cito key. Each run costs one Cito credit.
(function () {
  "use strict";
  var WORKER = window.CONFIG.WORKER_URL;
  var CITO = "https://api.citoapi.com/api/v1";
  var MAX_ROWS = 500, MAX_CHILDREN = 200;
  var TOKEN_KEY = "citoExplorerToken";
  var $ = function (id) { return document.getElementById(id); };

  var endpoints = [], current = null, lastData = null, lastText = "", view = "table";
  var sortKey = null, sortDir = 1, totalCalls = 0;

  function el(tag, props, kids) {
    var n = document.createElement(tag);
    if (props) Object.keys(props).forEach(function (k) {
      if (k === "text") n.textContent = props[k]; else if (k === "class") n.className = props[k]; else n.setAttribute(k, props[k]);
    });
    (kids || []).forEach(function (c) { n.appendChild(c); });
    return n;
  }
  function say(msg, bad) { var s = $("statusline"); s.textContent = msg; s.className = bad ? "bad" : ""; }
  function store(get, v) {
    try { if (get) return sessionStorage.getItem(TOKEN_KEY) || ""; if (v) sessionStorage.setItem(TOKEN_KEY, v); else sessionStorage.removeItem(TOKEN_KEY); } catch (e) { /* storage blocked */ }
    return "";
  }

  // ---- endpoint list ----
  function loadEndpoints() {
    return fetch("cito-endpoints.json").then(function (r) { if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); })
      .catch(function () {
        say("Couldn't load the endpoint list. You can still run any path below.", true);
        return [{ path: "/cs2/live", tag: "cs2 · Live", summary: "Live CS2 matches", params: [] }, { path: "/valorant/live", tag: "valorant · Live", summary: "Live Valorant matches", params: [] }];
      });
  }
  function sortedTags(list) {
    var tags = [];
    list.forEach(function (e) { if (tags.indexOf(e.tag) < 0) tags.push(e.tag); });
    return tags.sort(function (a, b) {
      // The games the site uses first, and "Live" before the rest of each game.
      var ga = ["cs2", "valorant", "dota2", "lol", "cod"].indexOf(a.split(" ")[0]), gb = ["cs2", "valorant", "dota2", "lol", "cod"].indexOf(b.split(" ")[0]);
      var la = /Live/.test(a) ? 0 : 1, lb = /Live/.test(b) ? 0 : 1;
      return ga - gb || la - lb || a.localeCompare(b);
    });
  }
  function fillSelect(filter) {
    var sel = $("ep"), keep = current ? current.path : null, q = (filter || "").toLowerCase();
    sel.textContent = "";
    var list = endpoints.filter(function (e) { return !q || (e.path + " " + e.tag + " " + e.summary).toLowerCase().indexOf(q) >= 0; });
    sortedTags(list).forEach(function (t) {
      var g = el("optgroup", { label: t });
      list.filter(function (e) { return e.tag === t; }).forEach(function (e) { g.appendChild(el("option", { value: e.path, text: e.path })); });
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
      var input;
      if (p.enum) {
        input = el("select", { "data-p": p.name });
        input.appendChild(el("option", { value: "", text: "(any)" }));
        p.enum.forEach(function (v) { input.appendChild(el("option", { value: String(v), text: String(v) })); });
      } else {
        input = el("input", { "data-p": p.name, type: "text", placeholder: p.type || "" });
      }
      box.appendChild(el("label", { class: "param" }, [
        el("span", { text: p.name + " " }, p.required ? [el("span", { class: "req", text: "*" })] : []),
        input,
        el("span", { text: p.description || "" })
      ]));
    });
  }
  function setParam(name, value) {
    var n = $("params").querySelector('[data-p="' + name + '"]');
    if (n) n.value = value;
    return n;
  }
  // The Cito path (with its query string) for the endpoint form, or the names still missing.
  function buildPath() {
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
    return { path: path + (qs.length ? "?" + qs.join("&") : "") };
  }

  // ---- running ----
  function runPath(path, transform) {
    var token = $("token").value.trim();
    if (!token) { say("Enter your admin token first.", true); $("token").focus(); return; }
    store(false, token);
    say("Loading " + path + " ..."); $("run").disabled = true; $("runpath").disabled = true;
    var t0 = performance.now();
    totalCalls++;
    $("calls").textContent = totalCalls + " call" + (totalCalls === 1 ? "" : "s") + " this visit (" + totalCalls + " Cito credit" + (totalCalls === 1 ? "" : "s") + ")";
    fetch(WORKER + "/admin/cito?path=" + encodeURIComponent(path), { headers: { Authorization: "Bearer " + token } }).then(function (r) {
      return r.text().then(function (text) { return { r: r, text: text }; });
    }).then(function (x) {
      var ms = Math.round(performance.now() - t0);
      var data;
      try { data = JSON.parse(x.text); } catch (e) { say("HTTP " + x.r.status + " in " + ms + " ms, the reply wasn't JSON: " + x.text.slice(0, 200), true); return; }
      if (x.r.status === 401) { say("The Worker rejected that admin token.", true); return; }
      if (!x.r.ok) { say("HTTP " + x.r.status + " in " + ms + " ms: " + (data && (data.error && (data.error.message || data.error) || data.message) || x.text.slice(0, 200)), true); return; }
      if (transform) data = transform(data);
      show(data, ms, x.text.length);
    }).catch(function (e) { say("Request failed: " + e.message, true); })
      .then(function () { $("run").disabled = false; $("runpath").disabled = false; });
  }
  function run(transform) {
    var b = buildPath();
    if (!b) { say("Choose an endpoint first.", true); return; }
    if (b.missing) { say("Fill in: " + b.missing.join(", "), true); var n = $("params").querySelector('[data-p="' + b.missing[0] + '"]'); if (n) n.focus(); return; }
    runPath(b.path, transform);
  }

  // ---- results ----
  // Cito wraps results as { success, data, meta }. The rows are the array in data, or the one array inside it.
  function rowsOf(data) {
    var d = data && data.data !== undefined ? data.data : data;
    if (Array.isArray(d)) return d;
    if (d && typeof d === "object") {
      var arrays = Object.keys(d).filter(function (k) { return Array.isArray(d[k]); });
      if (arrays.length === 1) return d[arrays[0]];
      if (d.matches && Array.isArray(d.matches)) return d.matches;
    }
    return null;
  }
  function show(data, ms, bytes) {
    lastData = data;
    lastText = JSON.stringify(data, null, 2);
    var rows = rowsOf(data);
    var n = rows ? rows.length : Object.keys((data && data.data) || data || {}).length;
    say("OK in " + ms + " ms, " + (bytes >= 1024 ? Math.round(bytes / 1024) + " KB" : bytes + " B") + (rows ? ", " + n + " row" + (n === 1 ? "" : "s") : ""));
    $("copyjson").disabled = false;
    $("viewbar").hidden = false; $("out").hidden = false;
    sortKey = null; $("filter").value = "";
    var tableable = rows && rows.length && typeof rows[0] === "object" && rows[0] !== null && !Array.isArray(rows[0]);
    $("vtable").disabled = !tableable;
    view = tableable ? "table" : "json";
    render();
  }
  function isTime(k, v) { return (typeof v === "number" && v > 1e9 && v < 4e9 && /time|_at$|date/i.test(k)) || (typeof v === "string" && /^\d{4}-\d\d-\d\dT/.test(v)); }
  function fmt(k, v) {
    if (v === null || v === undefined) return "";
    if (typeof v === "number" && isTime(k, v)) return new Date(v * 1000).toLocaleString();
    if (typeof v === "string" && isTime(k, v)) { var d = new Date(v); return isNaN(d) ? v : d.toLocaleString(); }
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
    // Logos, images and long link lists make poor columns; keep the readable ones first.
    cols = cols.filter(function (c) { return !/logo|image|banner|avatar|odds|streamLinks/i.test(c); }).slice(0, 16);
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
    return el("div", { class: "leaf" }, [el("span", { class: "k", text: k + ": " }), el("span", { class: s ? "s" : "", text: s ? JSON.stringify(v) : String(v) })]);
  }
  function tree(k, v, depth) {
    if (v === null || typeof v !== "object") return leaf(k, v);
    var keys = Object.keys(v), arr = Array.isArray(v);
    var d = el("details", depth < 2 ? { open: "" } : {});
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
    { label: "CS2 live", path: "/cs2/live", run: true },
    { label: "CS2 recent results", path: "/cs2/matches/past", set: { days: "1", limit: "50" }, run: true },
    { label: "CS2 match maps", path: "/cs2/matches/{matchId}/maps", focus: "matchId" },
    { label: "CS2 live scoreboard", path: "/cs2/live/{matchId}/scoreboard", focus: "matchId" },
    { label: "Valorant live", path: "/valorant/live", run: true },
    { label: "Valorant recent results", path: "/valorant/matches/past", set: { days: "1", limit: "50" }, run: true },
    { label: "Valorant match", path: "/valorant/matches/{matchId}", focus: "matchId" }
  ];
  function buildPresets() {
    var row = $("presets");
    PRESETS.forEach(function (p) {
      var b = el("button", { type: "button", text: p.label });
      b.onclick = function () {
        $("search").value = ""; fillSelect("");
        if (!byPath(p.path)) { say("That endpoint isn't in the list. Use \"Or any path\".", true); return; }
        $("ep").value = p.path; pick(p.path);
        Object.keys(p.set || {}).forEach(function (k) { setParam(k, p.set[k]); });
        if (p.focus) { var n = setParam(p.focus, ""); if (n) n.focus(); say("Enter a " + p.focus + " and press Run."); }
        if (p.run) run();
      };
      row.appendChild(b);
    });
  }

  function copy(text, what) {
    function done() { say("Copied " + what + "."); }
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, function () { say("Couldn't copy.", true); });
    else say("Copy isn't available in this browser.", true);
  }

  // The path box takes anything under /cs2, /valorant, /dota2, /lol or /cod, with or without the host.
  function cleanTyped(v) {
    v = v.trim().replace(/^https?:\/\/api\.citoapi\.com\/api\/v1/i, "");
    if (v && v.charAt(0) !== "/") v = "/" + v;
    return v;
  }

  function init() {
    $("token").value = store(true);
    buildPresets();
    $("run").onclick = function () { run(); };
    $("runpath").onclick = function () {
      var p = cleanTyped($("freepath").value);
      if (!p) { say("Type a path first, like /cs2/live.", true); return; }
      runPath(p);
    };
    $("freepath").onkeydown = function (e) { if (e.key === "Enter") $("runpath").click(); };
    $("ep").onchange = function () { pick($("ep").value); };
    $("search").oninput = function () { fillSelect($("search").value); };
    $("copyurl").onclick = function () { var b = buildPath(); if (b && b.path) copy(CITO + b.path, "URL"); else say("Fill in the required fields first.", true); };
    $("copyjson").onclick = function () { copy(lastText, "JSON"); };
    $("vtable").onclick = function () { view = "table"; render(); };
    $("vjson").onclick = function () { view = "json"; render(); };
    $("filter").oninput = render;
    loadEndpoints().then(function (list) { endpoints = list; fillSelect(""); });
  }
  init();
})();
