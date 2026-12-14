// Dota 2 source comparison (GRID vs OpenDota). A standalone test page: it is not linked from
// the main scores page and changes nothing there. It records the wall-clock time each source
// first reports an event, so the real delay of each can be measured on a live match.
(() => {
  const $ = (id) => document.getElementById(id);
  const POLL_MS = Number(new URLSearchParams(location.search).get("poll")) || 15000; // ?poll=ms for testing
  const clock = (t) => new Date(t).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" });
  const dur = (ms) => {
    const s = Math.round(Math.abs(ms) / 1000);
    return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
  };
  const norm = (n) => String(n ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const sameTeam = (a, b) => { a = norm(a); b = norm(b); return !!a && !!b && (a === b || a.includes(b) || b.includes(a)); };

  async function gql(path, query, variables = {}) {
    const res = await fetch(CONFIG.WORKER_URL + path, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query, variables }),
    });
    const json = await res.json().catch(() => null);
    if (!res.ok || !json) throw new Error(`GRID request failed (${res.status})`);
    if (json.errors?.length) throw new Error(json.errors[0].message);
    return json.data;
  }

  // Series State for this page: scores plus each map's start time and draft (picks and bans).
  const GRID_QUERY = `
    query CompareState($id: ID!) {
      seriesState(id: $id) {
        id valid started finished updatedAt format
        teams { id name score won }
        games {
          id started finished startedAt
          teams { id name score won }
          draftActions { id type sequenceNumber drafter { id type } draftable { id type name } }
        }
      }
    }`;
  const pretty = (n) => String(n ?? "?").replace(/\b\w/g, (c) => c.toUpperCase());
  const heroes = new Map(); // OpenDota hero id -> display name
  const heroName = (id) => heroes.get(id) ?? `hero #${id}`;
  async function loadHeroes() {
    try {
      const r = await fetch("https://api.opendota.com/api/heroes");
      if (r.ok) for (const h of await r.json()) heroes.set(h.id, h.localized_name);
    } catch { /* hero ids are shown instead */ }
  }
  // Draft timeline and per-map facts
  let draftLog, draftSeen, facts;
  const fact = (n) => (facts[n] ??= { odHeroIds: new Set() });
  function logDraft(source, key, text) {
    if (draftSeen.has(key)) return;
    draftSeen.add(key);
    draftLog.push({ t: Date.now(), source: source === "grid" ? "GRID" : "OpenDota", text });
    render();
  }

  // ---- Series picker ----
  let seriesList = [];
  async function loadList() {
    const pick = $("pick");
    try {
      const titles = (await gql("/central-data", QUERIES.titles)).titles;
      const dota = titles.find((t) => t.nameShortened === "dota" || /defense of the ancients 2/i.test(t.name));
      if (!dota) throw new Error("This GRID key can't see Dota 2.");
      const midnight = new Date(); midnight.setHours(0, 0, 0, 0);
      const data = await gql("/central-data", QUERIES.seriesList, {
        titleId: dota.id, from: midnight.toISOString(), to: new Date(Date.now() + 24 * 3600e3).toISOString(),
      });
      seriesList = data.allSeries.edges.map((e) => e.node).filter((s) => s.type !== "LOOPFEED");
      pick.replaceChildren(new Option("Choose a series…", ""));
      for (const s of seriesList) {
        const names = (s.teams ?? []).map((t) => t.baseInfo?.name ?? "TBD").join(" vs ");
        const when = new Date(s.startTimeScheduled).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" });
        pick.append(new Option(`${when} · ${names} · ${s.id}`, s.id));
      }
    } catch (e) { pick.replaceChildren(new Option("Couldn't load: " + e.message, "")); }
  }

  // ---- Event store ----
  // events: key -> { label, grid: ms|null, od: ms|null, order }
  let events, logRows, timer, watching, teamNames, seen;
  let kills; // { grid: Map(n -> [{total, t}]), od: Map(...) }  first time each total kill count was seen
  let polls, lastPoll, maxGap, ticker;
  function noteKills(source, n, total, t) {
    const list = kills[source].get(n) ?? [];
    if (!list.length || list[list.length - 1].total < total) list.push({ total, t });
    kills[source].set(n, list);
  }
  function record(source, key, label, order) {
    const e = events.get(key) ?? { label, grid: null, od: null, order };
    if (e[source] == null) {
      e[source] = Date.now();
      events.set(key, e);
      logRows.push({ t: e[source], source: source === "grid" ? "GRID" : "OpenDota", label });
      render();
    }
  }

  // ---- GRID ----
  let joinStarted = null; // what was already under way when we began watching: { series, maps }
  let gridMapOrdinal; // ordinal (this session) of each GRID game, by index in games[]
  // Maps are paired by their number within this session (the first map still being played when
  // we started watching is 1), but shown with the real series number: Map 2 stays "Map 2" even
  // when we joined during it.
  const ml = (n) => Number(n) + (gridMapOrdinal ?? 0);
  async function pollGrid() {
    const d = await gql("/series-state", GRID_QUERY, { id: watching });
    const st = d.seriesState;
    if (!st) { $("grid-now").textContent = "GRID has no state for this series yet."; return; }
    teamNames = teamNames ?? st.teams.map((t) => t.name);
    const age = st.updatedAt ? Date.now() - new Date(st.updatedAt).getTime() : null;
    const games = st.games ?? []; // includes a map still in its draft (not started yet)
    // Anchor map numbers to the map being played when we started watching. Maps already over by
    // then are ignored (OpenDota's live feed no longer lists them), so a mid-series start still
    // pairs the right maps. If every started map is over, the next map becomes number 1.
    const joining = gridMapOrdinal === undefined; // first poll of this watch
    if (joining) joinStarted = { series: !!st.started, maps: new Set() };
    if (gridMapOrdinal === undefined) {
      const firstOpen = games.findIndex((g) => !g.finished);
      gridMapOrdinal = firstOpen >= 0 ? firstOpen : games.length;
    }
    const lines = [`Series: <b>${st.teams.map((t) => `${t.name} ${t.score ?? 0}`).join(" – ")}</b> · started: <b>${st.started}</b> · finished: <b>${st.finished}</b>`,
      age != null ? `GRID <code>updatedAt</code> is <b>${dur(age)}</b> old` : ""];
    // Anything already started when we joined has no real start time to record: the time we first
    // saw it is just when we began watching.
    if (st.started && !joinStarted.series) record("grid", "series-start", "Series started", 0);
    games.forEach((g, i) => {
      if (i < gridMapOrdinal) return; // finished before we started watching
      const n = i - gridMapOrdinal + 1;
      const f = fact(n);
      if (g.startedAt && !f.gridStartedAt) f.gridStartedAt = new Date(g.startedAt).getTime();
      const acts = g.draftActions ?? [];
      f.gridDraftCount = acts.length;
      for (const a of acts) {
        const who = st.teams.find((t) => t.id === a.drafter?.id)?.name ?? a.drafter?.id ?? "?";
        if (!f.gridFirstAction) f.gridFirstAction = Date.now();
        logDraft("grid", `g${n}-d${a.sequenceNumber}`, `Map ${ml(n)} #${a.sequenceNumber}: ${who} ${a.type} ${pretty(a.draftable?.name)}`);
      }
      if (acts.length) lines.push(`Map ${i + 1} draft: <b>${acts.length}</b> actions so far`);
      if (!g.started) return;
      const sc = (g.teams ?? []).map((t) => t.score ?? 0);
      const total = sc.reduce((a, b) => a + b, 0);
      lines.push(`Map ${i + 1}: ${(g.teams ?? []).map((t) => `${t.name} ${t.score ?? 0}`).join(" – ")}${g.finished ? " (final)" : " (live)"}`);
      if (joining) joinStarted.maps.add(n);
      if (!joinStarted.maps.has(n)) record("grid", `m${n}-start`, `Map ${ml(n)} started`, n * 1000);
      if (total > 0) { noteKills("grid", n, total, Date.now()); record("grid", `m${n}-k${total}`, `Map ${ml(n)}: ${total} total kills`, n * 1000 + total); }
      if (g.finished) record("grid", `m${n}-end`, `Map ${ml(n)} ended`, n * 1000 + 999);
    });
    if (st.finished) record("grid", "series-end", "Series ended", 1e9);
    $("grid-now").innerHTML = lines.filter(Boolean).join("<br>");
  }

  // ---- OpenDota ----
  const odMaps = new Map(); // match_id -> session ordinal
  async function pollOpenDota() {
    // Through our Worker: it holds the API key, shares one copy of the feed between viewers
    // (refreshed at most every 15s) and enforces the daily call cap.
    const res = await fetch(CONFIG.WORKER_URL + "/opendota/live");
    if (!res.ok) {
      let why = "";
      try { why = (await res.json()).error ?? ""; } catch { /* not JSON */ }
      throw new Error(`OpenDota route failed (${res.status})${why ? ": " + why : ""}`);
    }
    const stale = res.headers.get("X-Data-Note") === "stale";
    const all = await res.json();
    if (!teamNames) { $("od-now").textContent = "Waiting for GRID to report the team names…"; return; }
    const [a, b] = teamNames;
    const mine = all.filter((g) => g.league_id &&
      ((sameTeam(g.team_name_radiant, a) && sameTeam(g.team_name_dire, b)) || (sameTeam(g.team_name_radiant, b) && sameTeam(g.team_name_dire, a))))
      .sort((x, y) => Number(x.match_id) - Number(y.match_id));
    if (!mine.length) { $("od-now").textContent = "No live OpenDota game for these teams (yet)."; return; }
    const lines = [];
    for (const g of mine) {
      // A map already ended when we first see it was played before we started watching.
      if (!odMaps.has(g.match_id)) {
        if (g.deactivate_time > 0) continue;
        odMaps.set(g.match_id, odMaps.size + 1);
      }
      const n = odMaps.get(g.match_id);
      const f = fact(n);
      if (!f.odAppear) {
        f.odAppear = Date.now(); f.odAppearClock = g.game_time;
        logDraft("od", `m${n}-appear`, `Map ${ml(n)}: game appeared in OpenDota's live feed (clock ${g.game_time}s)`);
      }
      for (const p of g.players ?? []) {
        if (p.hero_id > 0 && !f.odHeroIds.has(p.hero_id)) {
          f.odHeroIds.add(p.hero_id);
          if (!f.odFirstHero) f.odFirstHero = Date.now();
          logDraft("od", `m${n}-h${p.hero_id}`, `Map ${ml(n)}: hero locked ${heroName(p.hero_id)} (${p.team === 0 ? g.team_name_radiant : g.team_name_dire}, clock ${g.game_time}s)`);
        }
      }
      const total = (g.radiant_score ?? 0) + (g.dire_score ?? 0);
      const age = g.last_update_time ? Date.now() - g.last_update_time * 1000 : null;
      const ended = g.deactivate_time > 0;
      lines.push(`Map ${ml(n)} (match ${g.match_id}): <b>${g.team_name_radiant} ${g.radiant_score} – ${g.dire_score} ${g.team_name_dire}</b> · clock <b>${dur(Math.max(g.game_time, 0) * 1000)}</b>${ended ? " · ended" : ""}` +
        (age != null ? ` · feed row is <b>${dur(age)}</b> old` : ""));
      // Only trust a start we watched happen: the clock must have been at or below 0 first. A map
      // first seen with a positive clock was joined mid-game, or the feed showed a stale value
      // (one game appeared at 900s and was at -79s two minutes later), so its start is unknown.
      if (g.game_time <= 0) f.odPre = true;
      if (g.game_time > 0 && f.odPre) record("od", `m${n}-start`, `Map ${ml(n)} started`, n * 1000);
      if (g.game_time > 0 && !f.odPre && !f.odJoinNote) {
        f.odJoinNote = true;
        logDraft("od", `m${n}-joined`, `Map ${ml(n)}: first seen at clock ${g.game_time}s, so its start time is unknown (joined mid-map or stale value)`);
      }
      if (total > 0) { noteKills("od", n, total, Date.now()); record("od", `m${n}-k${total}`, `Map ${ml(n)}: ${total} total kills`, n * 1000 + total); }
      if (ended) record("od", `m${n}-end`, `Map ${ml(n)} ended`, n * 1000 + 999);
    }
    $("od-now").innerHTML = lines.join("<br>") + (stale ? "<br><i>Showing a saved copy: the Worker couldn't refresh OpenDota just now.</i>" : "");
  }

  // ---- Rendering ----
  function render() {
    if (!events) return;
    const rows = [...events.values()].sort((x, y) => x.order - y.order);
    const diffs = [];
    for (const [n, g] of kills.grid) {
      const o = kills.od.get(n);
      if (!o?.length || !g.length) continue;
      const from = Math.max(g[0].total, o[0].total) + 1; // counts both sources were still below when we joined
      const to = Math.min(g[g.length - 1].total, o[o.length - 1].total);
      const first = (list, k) => list.find((x) => x.total >= k)?.t;
      for (let k = from; k <= to; k++) diffs.push(first(g, k) - first(o, k));
    }
    $("summary").replaceChildren(...rows.map((e) => {
      const tr = document.createElement("tr");
      const cell = (txt, cls) => { const td = document.createElement("td"); td.textContent = txt; if (cls) td.className = cls; return td; };
      let diffTxt = "waiting…", cls = "";
      if (e.grid != null && e.od != null) {
        const d = e.grid - e.od; // positive: OpenDota saw it first
        diffTxt = Math.abs(d) < 2000 ? "about the same" : d > 0 ? `OpenDota ${dur(d)} earlier` : `GRID ${dur(d)} earlier`;
        cls = d > 2000 ? "ahead" : d < -2000 ? "behind" : "";
      } else if (e.grid != null) diffTxt = "only GRID so far";
      else if (e.od != null) diffTxt = "only OpenDota so far";
      tr.append(cell(e.label), cell(e.grid != null ? clock(e.grid) : "–"), cell(e.od != null ? clock(e.od) : "–"), cell(diffTxt, cls));
      return tr;
    }));
    if (diffs.length) {
      const s = [...diffs].sort((x, y) => x - y), med = s[Math.floor(s.length / 2)];
      $("median").textContent = `${diffs.length} kill counts reached by both sources (counts both were already past when you joined are skipped). Median: ` +
        (Math.abs(med) < 2000 ? "about the same time." : med > 0 ? `OpenDota is ${dur(med)} ahead of GRID.` : `GRID is ${dur(med)} ahead of OpenDota.`) +
        ` Polled ${polls} times, longest gap between polls ${dur(maxGap)}. Resolution is about one poll interval.`;
    }
    const at = (t) => (t ? clock(t) : "–");
    $("draft-sum").replaceChildren(...Object.keys(facts).sort((a, b) => a - b).map((n) => {
      const f = facts[n], div = document.createElement("div");
      const st = events.get(`m${n}-start`);
      div.innerHTML = `<b>Map ${ml(n)}</b> · GRID: first draft action seen <b>${at(f.gridFirstAction)}</b> (${f.gridDraftCount ?? 0} actions so far) · ` +
        `<code>startedAt</code> <b>${at(f.gridStartedAt)}</b> · first showed started <b>${at(st?.grid)}</b> · ` +
        `OpenDota: game appeared <b>${at(f.odAppear)}</b>${f.odAppear ? ` (clock ${f.odAppearClock}s)` : ""} · first hero lock <b>${at(f.odFirstHero)}</b> (${f.odHeroIds.size}/10 heroes) · first showed started <b>${at(st?.od)}</b>`;
      return div;
    }));
    $("draft-log").replaceChildren(...draftLog.map((r) => {
      const tr = document.createElement("tr");
      [clock(r.t), r.source, r.text].forEach((v) => { const td = document.createElement("td"); td.textContent = v; tr.append(td); });
      return tr;
    }));
    $("log").replaceChildren(...[...logRows].reverse().map((r) => {
      const tr = document.createElement("tr");
      [clock(r.t), r.source, r.label].forEach((v) => { const td = document.createElement("td"); td.textContent = v; tr.append(td); });
      return tr;
    }));
  }

  async function tick() {
    const nowT = Date.now();
    if (lastPoll) maxGap = Math.max(maxGap, nowT - lastPoll);
    lastPoll = nowT; polls++;
    const msgs = [];
    for (const [name, fn] of [["GRID", pollGrid], ["OpenDota", pollOpenDota]]) {
      try { await fn(); } catch (e) { msgs.push(`${name}: ${e.message}`); }
    }
    $("status").textContent = (msgs.length ? msgs.join(" · ") + " · " : "") + `Last poll ${clock(Date.now())} · ${polls} polls · longest gap ${dur(maxGap)}`;
    render();
  }

  function begin() {
    const id = ($("manual").value.trim() || $("pick").value).trim();
    if (!id) { $("status").textContent = "Choose a series or paste an id first."; return; }
    watching = id; events = new Map(); logRows = []; teamNames = null; gridMapOrdinal = undefined; joinStarted = null; odMaps.clear();
    kills = { grid: new Map(), od: new Map() }; polls = 0; lastPoll = 0; maxGap = 0;
    draftLog = []; draftSeen = new Set(); facts = {};
    loadHeroes();
    const fromList = seriesList.find((s) => s.id === id);
    if (fromList) teamNames = (fromList.teams ?? []).map((t) => t.baseInfo?.name);
    $("go").disabled = true; $("stop").disabled = false;
    $("grid-now").textContent = "Polling…"; $("od-now").textContent = "Polling…";
    render(); tick();
    startTicker();
  }
  // A timer inside a Web Worker keeps its pace when the tab is in the background; ordinary page
  // timers get throttled or paused there. Falls back to setInterval if workers aren't available.
  function startTicker() {
    stopTicker();
    try {
      const src = `let id; onmessage = (e) => { clearInterval(id); if (e.data) id = setInterval(() => postMessage(1), e.data); };`;
      ticker = new Worker(URL.createObjectURL(new Blob([src], { type: "text/javascript" })));
      ticker.onmessage = () => tick();
      ticker.postMessage(POLL_MS);
    } catch { timer = setInterval(tick, POLL_MS); }
  }
  function stopTicker() {
    clearInterval(timer);
    if (ticker) { ticker.postMessage(0); ticker.terminate(); ticker = null; }
  }
  function end() {
    stopTicker(); $("go").disabled = false; $("stop").disabled = true;
    $("status").textContent += " · Stopped.";
  }

  $("go").onclick = begin;
  $("stop").onclick = end;
  $("reload").onclick = loadList;
  $("copy").onclick = async () => {
    const lines = [...(events?.values() ?? [])].sort((x, y) => x.order - y.order).map((e) =>
      `${e.label}\tGRID ${e.grid != null ? clock(e.grid) : "-"}\tOpenDota ${e.od != null ? clock(e.od) : "-"}`);
    lines.push("", $("median").textContent, "", "Draft:", $("draft-sum").innerText,
      ...(draftLog ?? []).map((r) => `${clock(r.t)}\t${r.source}\t${r.text}`));
    try { await navigator.clipboard.writeText(lines.join("\n")); $("status").textContent = "Copied results."; }
    catch { $("status").textContent = "Couldn't copy; select the table instead."; }
  };
  loadList();
})();
