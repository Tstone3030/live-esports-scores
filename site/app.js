const { WORKER_URL, POLL_MS } = window.CONFIG;
const DETAIL_POLL_MS = window.CONFIG.DETAIL_POLL_MS ?? 10000;
const Q = window.QUERIES;
// Dev-only extras (the OpenDota on/off toggle, the OpenDota status line and the explorer links) show only when the
// page is served by the dev Worker, which sets ENV to "dev" in config.js. The public site never does.
const DEV = window.CONFIG.ENV === "dev";
// Riot Open Access allows 120 requests per series per hour, so poll an open match at most once a minute.
const VALORANT_DETAIL_POLL_MS = Math.max(DETAIL_POLL_MS, 60000);
const GAMES = {
  dota2: /\bdota\s?2\b|defense of the ancients 2/i,
  cs2: /\bcs\s?2\b|counter-?strike\s?2/i,
  valorant: /\bvalorant\b/i,
};

// Valorant data comes from Riot Open Access, which uses its own key. The Worker serves it
// under /riot/*; everything else uses the GRID key.
const apiPath = (game, p) => (game === "valorant" ? "/riot" : "") + p;
const roundBased = (game) => game === "cs2" || game === "valorant";
let active = "dota2";
let timer;
let titleIds = null; // { dota2: "id", cs2: "id" } - resolved once from Central Data

// A small notice while requests wait for the Worker's call budget to refill.
let busyWaits = 0;
function busyNote(on) {
  document.body.classList.toggle("is-busy", !!on); // the grey placeholders show the message too while this is on
  let n = document.getElementById("busy-note");
  if (on && !n) {
    n = el("div", "busy-note", "Busy \u2014 retrying shortly\u2026");
    n.id = "busy-note";
    n.setAttribute("role", "status");
    document.body.append(n);
  } else if (!on && n) n.remove();
}
async function busyWait(seconds) {
  busyWaits++;
  busyNote(true);
  await new Promise((r) => setTimeout(r, seconds * 1000));
  if (--busyWaits <= 0) busyNote(false);
}

async function gql(path, query, variables = {}, attempt = 0) {
  let res, json;
  try {
    res = await fetch(WORKER_URL + path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
    });
    json = await res.json().catch(() => null);
  } catch (err) {
    // Network blip: retry once.
    if (attempt < 1) { await new Promise((r) => setTimeout(r, 1000)); return gql(path, query, variables, attempt + 1); }
    throw err;
  }
  if (!res.ok || !json) {
    // Busy (the Worker's call budget or a provider limit): wait as long as the Worker says, up to twice,
    // with a small "busy" notice, since the budget refills over about a minute.
    if (res.status === 429 && attempt < 2) {
      const hint = Number(json?.errors?.[0]?.extensions?.retryAfter) || Number(res.headers.get("Retry-After")) || 0;
      await busyWait(Math.min(15, Math.max(2, hint || 3 * (attempt + 1))));
      return gql(path, query, variables, attempt + 1);
    }
    // Upstream hiccup: retry once after a short pause.
    if (res.status >= 500 && attempt < 1) {
      await new Promise((r) => setTimeout(r, 1500));
      return gql(path, query, variables, attempt + 1);
    }
    throw new Error(res.status === 429 ? "Busy: too many requests right now. Try again in a few seconds." : `${path} ${res.status}`);
  }
  if (json.errors) {
    // GRID can return usable data alongside errors (e.g. a field not ready for a game that
    // is just starting). Use the data when there is some; only fail when there is none.
    console.warn("GraphQL errors", json.errors);
    if (!json.data) throw new Error(json.errors.map((e) => e.message).join("; "));
  }
  return json.data;
}

const $ = (s) => document.querySelector(s);
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};

async function resolveTitles() {
  if (titleIds) return titleIds;
  const { titles } = await gql("/central-data", Q.titles);
  titleIds = {};
  for (const [key, re] of Object.entries(GAMES)) {
    const t = titles.find((x) => re.test(x.name) || re.test(x.nameShortened));
    if (t) titleIds[key] = t.id;
  }
  return titleIds;
}

// Team logos come from Central Data (series.teams[].baseInfo.logoUrl); Series State teams
// are matched to them by GRID team id, falling back to name.
function logoFor(series, team) {
  const info = (series?.teams ?? [])
    .map((t) => t.baseInfo)
    .find((b) => b && ((team.id && b.id === team.id) || b.name === team.name));
  const url = info?.logoUrl;
  if (typeof url === "string" && url.startsWith("https://")) return url;
  return window.Cito?.logo?.(series, team.name) ?? null; // Cito's logo when GRID has none (and for Cito-only matches)
}

// A team with no logo gets a coloured tile with its first letter, so names line up and every card has an icon.
function monogram(name) {
  const n = (name ?? "").trim();
  const tbd = !n || /^tbd\b/i.test(n);
  const m = el("span", "logo mono" + (tbd ? " tbd" : ""), tbd ? "?" : [...n][0].toUpperCase());
  if (!tbd) m.style.setProperty("--h", String([...n.toLowerCase()].reduce((a, c) => (a * 31 + c.charCodeAt(0)) % 360, 7)));
  m.setAttribute("aria-hidden", "true");
  return m;
}

function teamLabel(series, team, tag = "span") {
  const wrap = el(tag, "name");
  const url = logoFor(series, team);
  if (url) {
    const img = el("img", "logo");
    img.src = url;
    img.alt = "";
    img.loading = "lazy";
    img.addEventListener("error", () => img.replaceWith(monogram(team.name)));
    wrap.append(img);
  } else wrap.append(monogram(team.name));
  wrap.append(document.createTextNode(team.name ?? "TBD"));
  return wrap;
}

// "Starts in 25 min · 3:00 PM", "Due now · 3:00 PM", or a full date for later days.
function startLabel(ts, now) {
  const d = new Date(ts);
  const time = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const mins = Math.round((d - now) / 60000);
  if (mins < -15) {
    const late = -mins;
    const ago = late < 60 ? `${late}m` : `${Math.floor(late / 60)}h ${late % 60}m`;
    return `Was due ${time} · ${ago} ago, no data yet`;
  }
  if (mins <= 0) return `Due now · ${time}`;
  if (mins < 60) return `Starts in ${mins} min · ${time}`;
  if (mins < 24 * 60) return `Starts in ${Math.floor(mins / 60)}h ${mins % 60}m · ${time}`;
  return `Scheduled · ${d.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" })} ${time}`;
}

// Every match has its own address, so a card is a real link: right-click or ctrl-click opens it in a new tab.
const matchHash = (game, series) => "#/" + game + "/" + encodeURIComponent(series.id);
const parseHash = () => {
  const m = /^#\/(dota2|cs2|valorant)\/(.+)$/.exec(location.hash);
  if (!m) return null;
  try { return { game: m[1], id: decodeURIComponent(m[2]) }; } catch { return null; }
};
const listUrl = () => location.pathname + location.search;

// A match that hasn't started has no state yet. This stands in for it, so the match can be opened and watched until it goes live.
function pregameState(series) {
  return {
    id: series.id, valid: true, started: false, finished: false, pregame: true, updatedAt: null,
    format: series.format?.nameShortened ?? null,
    teams: (series.teams ?? []).map((t) => ({ id: t.baseInfo?.id, name: t.baseInfo?.name, score: 0, won: false, players: [] })),
    games: [],
  };
}
// What an open match shows: the live state when there is one, otherwise the waiting page. Dota 2's OpenDota overlay needs a
// started GRID series, so it only ever sees a real state. Matches long past their start with no data still report no stats.
function shownOrPre(series, st, game) {
  if (!st && lastDetail.get(series.id)?.st?.started) return null; // GRID has gone quiet on a match that was under way: the caller keeps the last stats
  const shown = shownState(series, st ?? (game === "dota2" || series.cito ? null : pregameState(series)), game);
  if (shown) return shown.pregame && shown.started ? { ...shown, pregame: false } : shown; // Cito can start the waiting state ahead of GRID
  return Date.parse(series.startTimeScheduled) > Date.now() - 3 * 3600e3 ? pregameState(series) : null;
}
// A match that was waiting and has just gone live opens on its live map, so the round and timer are in view.
function followLive(shown) {
  const was = selected.pregame;
  selected.pregame = !!shown.pregame;
  if (!was || shown.pregame || selected.view !== "total") return;
  const i = (shown.games ?? []).findIndex((g) => g.started && !g.finished);
  if (i >= 0) selected.view = i;
}
const startsSoon = (series) => Date.parse(series.startTimeScheduled) - Date.now() < 20 * 60e3; // also true once the start time has passed

// The last score shown for each cell, so a number that changed on a live card can flash once.
const scoreMem = new Map(), flashAt = new Map();
const FLASH_MS = 2600;
let quietUntil = Date.now() + 8000; // numbers settling right after a page or tab opens are not news
function scoreCell(cls, value, key, live) {
  const v = String(value ?? "–");
  const prev = scoreMem.get(key);
  scoreMem.set(key, v);
  const now = Date.now();
  if (live && prev !== undefined && prev !== v && v !== "–" && now > quietUntil) flashAt.set(key, now);
  const since = now - (flashAt.get(key) ?? -Infinity);
  const d = el("span", "d", v);
  if (live && since < FLASH_MS) {
    // A list redrawn mid-flash carries on from where the animation was instead of starting over.
    d.classList.add("flash");
    d.style.animationDelay = `-${since}ms`;
  }
  const c = el("span", cls);
  c.append(d);
  return c;
}

function card(series, state, onOpen, pending = false) {
  const openable = !!onOpen; // a match that hasn't started can be opened too, and waits there for its first round
  const c = el(openable ? "a" : "article", "card");
  if (openable) c.href = matchHash(active, series);
  const finished = !!state?.finished;
  const live = !finished && !!state?.started;
  c.classList.add(finished ? "is-final" : live ? "is-live" : "is-scheduled");
  const games = (state?.games ?? []).filter((g) => g.started);
  c.style.setProperty("--maps", String(games.length));

  const head = el("div", "meta");
  head.append(el("span", "meta-t", tournamentOf(series) ?? ""));
  if (series.format?.nameShortened) head.append(el("span", "chip fmt", series.format.nameShortened));
  if (series.cito || state?.source === "cito") head.append(el("span", "chip cito", "Cito")); // a match only Cito lists, or one GRID has no data for
  c.append(head);

  // Column labels for the per-map scores (M1, M2, ...), aligned with the team rows below.
  if (games.length) {
    const cols = el("div", "team cols");
    cols.append(el("span", "name"));
    games.forEach((g, i) => {
      const m = el("span", "mscore", `M${i + 1}`);
      if (g.map?.name && !/defense of the ancients|dota/i.test(g.map.name)) m.title = g.map.name;
      cols.append(m);
    });
    cols.append(el("span", "score"));
    c.append(cols);
  }

  const teams = state?.teams?.length
    ? state.teams
    : (series.teams ?? []).map((t) => ({ id: t.baseInfo?.id, name: t.baseInfo?.name, score: "–" }));
  teams.forEach((t) => {
    const row = el("div", "team" + (t.won ? " won" : ""));
    row.append(teamLabel(series, t));
    const mk = [active, series.id, t.id ?? t.name].join("|");
    games.forEach((g, gi) => {
      const gt = (g.teams ?? []).find((x) => (t.id && x.id === t.id) || x.name === t.name);
      row.append(scoreCell("mscore" + (gt?.won ? " w" : "") + (g.finished ? "" : " live"), gt?.score, mk + "|m" + gi, live));
    });
    row.append(scoreCell("score", t.score, mk + "|s", live));
    c.append(row);
  });

  const foot = el("div", "card-foot");
  let status = "Scheduled";
  if (finished) status = "Final";
  else if (live) status = "Live";
  let label = status;
  if (live) {
    const cur = games.find((g) => !g.finished);
    label = cur ? `Live · Map ${games.indexOf(cur) + 1}${mapLabel(cur)}` : "Live · between maps";
  }
  if (finished && state?.forfeited) label = "Forfeit"; // GRID reports the series as forfeited: the score stands, no maps were played
  const s = el("div", "status " + status.toLowerCase() + (finished && state?.forfeited ? " forfeit" : ""), label);
  if (live && games.some((g) => g.od && !g.finished)) s.append(el("span", "chip od", "OpenDota"));
  if (live && games.some((g) => g.cito?.scores && !g.finished)) s.append(el("span", "chip cito", "Cito")); // score and round from Cito
  if (status === "Scheduled") s.textContent = pending ? "Checking for result…" : startLabel(series.startTimeScheduled, Date.now());
  foot.append(s);

  if (openable) {
    c.classList.add("clickable");
    foot.append(el("span", "hint", state?.started || state?.finished ? "Player stats →" : "Open match →"));
    // A plain click opens the match in this page; ctrl/cmd/shift/middle click and the context menu are left to the browser.
    c.addEventListener("click", (e) => {
      if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
      e.preventDefault();
      onOpen(series);
    });
  }
  c.append(foot);
  if (DEV && active === "dota2" && live) c.append(odStatusLine(series, state));
  return c;
}

// Tournament name for display. GRID's full name carries the stage in parentheses, e.g.
// "Pacific - LCQ (Regional Qualifier: Regional Qualifier)"; its short name is only the stage.
// So Valorant regional events show as "VCT <Region>", and other games use the parent event's
// short name, falling back to the full name without the stage.
const isGridTest = (s) => [s.tournament?.name, s.tournament?.nameShortened, s.tournament?.parent?.name].some((n) => /\bgrid[-_ ]?test\b/i.test(n ?? ""));

function tournamentOf(s) {
  const t = s.tournament;
  if (!t) return null;
  const base = (t.name ?? "").replace(/\s*\([^)]*\)\s*$/, "").trim();
  if (s.title?.nameShortened === "val") {
    const m = /^(Pacific|Americas|EMEA|China)\b/i.exec(base);
    if (m) {
      const r = m[1].toLowerCase();
      return "VCT " + (r === "emea" ? "EMEA" : r.charAt(0).toUpperCase() + r.slice(1));
    }
  }
  // Other games: the parent event's short name (e.g. "EPL Regular Season 8"), since the
  // tournament's own short name is only the stage.
  return t.parent?.nameShortened || base || t.nameShortened || null;
}

// ---- Match list: sections by time, with tournament and team filters ----
const listFilter = { tournament: "", q: "" };
let lastRows = []; // [{ s, st, k }] from the latest refresh
let showFinished = false;
let showLate = false; // Overdue matches start hidden
try {
  showFinished = localStorage.getItem("list.showFinished") === "1";
  showLate = localStorage.getItem("list.showLate") === "1";
} catch { /* storage may be blocked */ }

const SOON_MS = 3 * 3600e3; // matches starting within 3 hours (or already due) are "Starting soon"
const OVERDUE_MS = 2 * 3600e3; // past their start time by this much with no data from GRID: "Overdue"

function sectionsFor(rows, now) {
  const t = (r) => new Date(r.s.startTimeScheduled).getTime();
  const byTime = (a, b) => t(a) - t(b);
  const live = rows.filter((r) => r.k === "live").sort(byTime);
  const open = rows.filter((r) => r.k === "live?" || r.k === "upcoming");
  const late = rows.filter((r) => r.k === "late").sort((a, b) => t(b) - t(a));
  const soon = open.filter((r) => t(r) <= now + SOON_MS).sort(byTime);
  const later = open.filter((r) => t(r) > now + SOON_MS).sort(byTime);
  const done = rows.filter((r) => r.k === "final").sort((a, b) => t(b) - t(a));
  // "Later" is split by the viewer's calendar day, so Dec 17 and Dec 18 matches sit in separate sections.
  const dayKey = (ms) => { const d = new Date(ms); return d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate(); };
  const today = dayKey(now);
  const tomorrow = dayKey(now + 24 * 3600e3);
  const fmtDay = (ms, opts) => new Date(ms).toLocaleDateString([], opts);
  const days = [];
  for (const r of later) {
    const k = dayKey(t(r));
    let g = days[days.length - 1];
    if (!g || g.day !== k) {
      const label = k === today ? "Later today"
        : k === tomorrow ? "Tomorrow · " + fmtDay(t(r), { weekday: "short", month: "short", day: "numeric" })
        : fmtDay(t(r), { weekday: "long", month: "short", day: "numeric" });
      g = { key: "later", day: k, title: label, rows: [] };
      days.push(g);
    }
    g.rows.push(r);
  }
  return [
    { key: "live", title: "Live now", rows: live },
    { key: "soon", title: "Starting soon", rows: soon },
    ...days,
    { key: "late", title: "Overdue · no data from GRID yet", rows: late },
    { key: "done", title: "Finished", rows: done },
  ];
}

function syncToolbar() {
  // The sound button belongs to the open match, so it only shows in the match view.
  document.querySelectorAll("[data-sound-toggle]").forEach((b) => { b.hidden = !selected; });
  document.querySelectorAll("[data-od-toggle]").forEach((b) => {
    b.hidden = !DEV || active !== "dota2";
    b.textContent = "OpenDota: " + (window.ODOverlay.on ? "On" : "Off");
    b.setAttribute("aria-pressed", String(window.ODOverlay.on));
  });
  const bar = $("#toolbar");
  if (!bar) return;
  bar.hidden = !!selected || !viewRows().length;
  const sel = $("#f-tournament");
  const names = [...new Set(viewRows().map((r) => tournamentOf(r.s)).filter(Boolean))].sort();
  if (listFilter.tournament && !names.includes(listFilter.tournament)) listFilter.tournament = "";
  // Rebuild only when the list of tournaments changed, so an open dropdown isn't closed by a refresh.
  const sig = names.join("\u0000");
  if (sel.dataset.sig !== sig) {
    sel.dataset.sig = sig;
    sel.replaceChildren(new Option("All tournaments", ""), ...names.map((n) => new Option(n, n)));
  }
  sel.value = listFilter.tournament;
}

// Dota 2 rows get OpenDota's numbers laid over GRID's. lastRows itself keeps GRID's data only.
function overlayRow(r) {
  if (r.s.cito) return r; // a Cito-only match is already Cito's data
  const st = shownState(r.s, r.st, active);
  return st === r.st ? r : { ...r, st, k: statusOf(r.s, st, Date.now()) };
}
// TEMPORARY (remove at launch): one line saying whether OpenDota is covering a Dota 2 match.
function odStatusLine(series, st) {
  return el("div", "od-status", window.ODOverlay.status(series, st));
}
// Dota 2 only: OpenDota's finished maps fill what GRID has no stats for, its live feed is laid over
// any map still in progress, and a map it ended gets its players once OpenDota has them. None of
// this ever changes the GRID data itself, and GRID's own stats win as soon as they exist.
// CS2 and Valorant: Cito's live round and score go over a map GRID shows in progress (CS2), and a
// finished map GRID sent only zeros for gets Cito's player stats. GRID's numbers win once they exist.
// The overlays and fallbacks only add to GRID's data. If one throws, show GRID's own state: the list must still draw.
const shownState = (series, st, game) => {
  try { return shownStateRaw(series, st, game); } catch (e) { console.error("overlay failed:", e); return st; }
};
const shownStateRaw = (series, st, game) => {
  if (game === "dota2") return window.ODFallback.placeholders(series, window.ODFallback.fillEnded(series, window.ODOverlay.apply(series, window.ODFallback.apply(series, st))));
  // A CS2 match GRID has no data for that Cito shows as completed: Cito's score, maps and stats stand in for it.
  if (game === "cs2" && !series.cito && !st?.started) { const c = window.Cito.noGrid(series, st); if (c) return c; }
  if ((game === "cs2" || game === "valorant") && !series.cito) return withTotals(window.Cito.fill(series, window.Cito.apply(series, st, game), game));
  return st;
};

// After Cito filled a map, the series totals are summed from the maps again (GRID's own series
// totals are zeros in that case), but only once no finished map is left without stats.
function withTotals(st) {
  if (!st?.cito?.fallback) return st;
  const started = (st.games ?? []).filter((g) => g.started);
  if (!started.length || started.some((g) => g.finished && gameAllZero(g))) return st;
  const tot = comboTeams(started);
  return { ...st, teams: (st.teams ?? []).map((t) => ({ ...t, players: tot.find((x) => x.id === t.id)?.players ?? t.players })) };
}

// Rows on screen. The Valorant list also carries matches only Cito lists.
const viewRows = () => (active === "valorant" ? lastRows.concat(window.Cito.extraRows(lastRows)) : lastRows);

// A match opened from its address (a new tab, a bookmark, Back/Forward): opens once the list has it.
let pendingDeep = parseHash(), deepTries = 0;
function tryDeep() {
  if (!pendingDeep || selected) return false;
  const row = viewRows().find((r) => r.s.id === pendingDeep.id);
  if (!row) return false;
  pendingDeep = null;
  openDetail(row.s, false);
  return true;
}

let enterNext = true, enterTimer = 0, loadingTimer = 0;
const gridReady = new Set(); // games whose GRID list has arrived this visit (Cito rows wait for it so they are not shown twice)

// Nothing on screen for the first moments of a load, then the placeholders: a load that takes a blink shows neither.
function showLoading() {
  clearTimeout(loadingTimer);
  const list = $("#list");
  list.replaceChildren();
  loadingTimer = setTimeout(() => {
    if (!selected && !list.children.length) list.replaceChildren(skeleton());
  }, 300);
}

// A saved list (GRID's, or Cito's own Valorant matches kept from last time) shows at once and is refreshed behind it.
function showCachedOrLoading() {
  if (showSavedList()) { enterNext = false; return; }
  if (active === "valorant" && window.Cito.extraRows([]).length) {
    lastRows = [];
    enterNext = false;
    syncToolbar();
    renderRows();
    return;
  }
  enterNext = true;
  showLoading();
}

// Grey placeholder cards shown while a list loads for the first time.
function skeleton() {
  const sec = el("section", "group");
  const head = el("h2", "group-head");
  head.append(el("span", "group-title", "Loading matches"), el("span", "sk-busy", "Busy \u2014 retrying shortly\u2026"));
  const cards = el("div", "cards");
  for (let i = 0; i < 6; i++) {
    const c = el("div", "sk");
    c.append(el("i"), el("i"), el("i"), el("i"));
    cards.append(c);
  }
  sec.append(head, cards);
  sec.setAttribute("role", "status");
  sec.setAttribute("aria-label", "Loading matches");
  return sec;
}

function renderRows() {
  clearTimeout(loadingTimer);
  const list = $("#list");
  if (selected) return;
  if (tryDeep()) return;
  if (!viewRows().length) {
    list.replaceChildren(el("p", "empty", "No series today."));
    return;
  }
  const now = Date.now();
  const q = listFilter.q.trim().toLowerCase();
  const rows = viewRows().map(overlayRow).filter((r) =>
    (!listFilter.tournament || tournamentOf(r.s) === listFilter.tournament) &&
    (!q || [...(r.s.teams ?? []).map((t) => t.baseInfo?.name), ...(r.st?.teams ?? []).map((t) => t.name)].some((n) => (n ?? "").toLowerCase().includes(q)))
  );
  const groups = sectionsFor(rows, now).filter((g) => g.rows.length);
  if (!groups.length) {
    list.replaceChildren(el("p", "empty", "No matches fit those filters."));
    return;
  }
  list.replaceChildren(...groups.map((g) => {
    const sec = el("section", "group " + g.key);
    const foldable = g.key === "done" || g.key === "late";
    const isShown = g.key === "done" ? showFinished : showLate;
    const collapsed = foldable && !isShown;
    const head = el(foldable ? "button" : "h2", "group-head");
    head.append(el("span", "group-title", g.title), el("span", "group-count", String(g.rows.length)));
    if (foldable) {
      head.type = "button";
      head.setAttribute("aria-expanded", String(!collapsed));
      head.append(el("span", "group-toggle", collapsed ? "Show" : "Hide"));
      head.addEventListener("click", () => {
        if (g.key === "done") showFinished = !showFinished; else showLate = !showLate;
        try {
          localStorage.setItem(g.key === "done" ? "list.showFinished" : "list.showLate", (g.key === "done" ? showFinished : showLate) ? "1" : "0");
        } catch { /* ignore */ }
        renderRows();
      });
    }
    sec.append(head);
    if (!collapsed) {
      const cards = el("div", "cards");
      g.rows.forEach((r, i) => {
        const c = card(r.s, r.st, openDetail, r.k === "live?" && !r.st && !noFeed.has(r.s.id) && new Date(r.s.startTimeScheduled) < now - 15 * 60e3);
        c.style.setProperty("--i", String(Math.min(i, 12)));
        cards.append(c);
      });
      sec.append(cards);
    }
    return sec;
  }));
  // Cards ease in once when a list first appears (new tab, first load), not on every refresh.
  if (enterNext) {
    enterNext = false;
    list.classList.add("enter");
    clearTimeout(enterTimer);
    enterTimer = setTimeout(() => list.classList.remove("enter"), 1200);
  }
}

$("#f-tournament")?.addEventListener("change", (e) => { listFilter.tournament = e.target.value; renderRows(); });
$("#f-search")?.addEventListener("input", (e) => { listFilter.q = e.target.value; renderRows(); });

// ---- Match detail: players and stats ----
let selected = null; // { series, game, view }  view: "total" or a game index
const detailCache = new Map(); // finished series are fetched once
const lastDetail = new Map(); // last good state per series, shown if a refresh fails

const fmt = (v) => (v == null ? "–" : String(v));

const TEXT_COLS = new Set(["Player", "Hero", "Agent"]);

function table(headers, rows) {
  const t = el("table", "stats");
  const cls = headers.map((h) => (TEXT_COLS.has(h) ? "txt" : "num"));
  const head = el("tr");
  headers.forEach((h, i) => head.append(el("th", cls[i], h)));
  t.append(head);
  rows.forEach((r) => {
    const tr = el("tr");
    r.forEach((c, i) => tr.append(el("td", cls[i], fmt(c))));
    t.append(tr);
  });
  return t;
}

// CS2 kills with headshots in parentheses, e.g. 42(12).
const kHs = (p) => (p.kills == null ? null : p.headshots == null ? p.kills : `${p.kills}(${p.headshots})`);

// True when every player counter of a game is zero or missing (GRID sent no player stats for it).
const gameAllZero = (g) => (g.teams ?? []).flatMap((t) => t.players ?? []).every((p) => !p.kills && !p.deaths && !p.killAssistsGiven && !p.damageDealt);

// CS2 round segments of a game (all segments when none are typed as rounds).
function roundsOf(g) {
  const segs = g.segments ?? [];
  return segs.some((s) => /round/i.test(s.type ?? "")) ? segs.filter((s) => /round/i.test(s.type ?? "")) : segs;
}

// First bloods (rounds where the player's firstKill is true) and big-sniper kills (AWP in
// CS2, Operator in Valorant), summed over games.
function roundExtras(games, sniper) {
  const out = new Map();
  // none / some: whether any map gave this player a first-blood figure. Cito sometimes sends none; that is a dash, not a 0.
  const slot = (id) => out.get(id) ?? out.set(id, { fb: 0, awp: 0, none: false, some: false }).get(id);
  for (const g of games) {
    for (const r of roundsOf(g)) {
      for (const t of r.teams ?? []) for (const p of t.players ?? []) { const s = slot(p.id); s.some = true; if (p.firstKill) s.fb++; }
    }
    for (const t of g.teams ?? []) {
      for (const p of t.players ?? []) {
        if (p.fkNone) slot(p.id).none = true; else if (p.fromCito) slot(p.id).some = true;
        if (p.fkFill) slot(p.id).fb += p.fkFill; // first bloods from Cito for a map GRID had no stats for
        const n = (p.weaponKills ?? []).filter((w) => sniper.test(w.weaponName ?? "")).reduce((a, w) => a + (w.count ?? 0), 0);
        if (n) slot(p.id).awp += n;
      }
    }
  }
  return out;
}

function healthText(p) {
  if (p.alive == null) return null;
  if (!p.alive) return "Dead";
  if (p.currentHealth == null) return "Alive";
  return p.maxHealth ? `${p.currentHealth}/${p.maxHealth} HP` : `${p.currentHealth} HP`;
}

// Health as a bar with the figures on it. Without a maximum to measure against, the plain text stays.
function healthBar(p) {
  const text = healthText(p);
  const hp = !p.alive ? 0 : p.currentHealth;
  if (text == null || hp == null || (p.alive && !p.maxHealth)) return text;
  const pct = p.alive ? Math.max(0, Math.min(100, (hp / p.maxHealth) * 100)) : 0;
  const bar = el("div", "hpbar " + (!p.alive ? "dead" : pct > 50 ? "high" : pct > 25 ? "mid" : "low"));
  bar.setAttribute("role", "img");
  bar.setAttribute("aria-label", "Health " + text);
  const fill = el("i");
  fill.style.width = pct + "%";
  bar.append(fill, el("span", null, p.alive ? `${hp}/${p.maxHealth}` : "Dead"));
  return bar;
}

// CS2 and Valorant players spawn with 100 health, and GRID sends no maximum for them (anything above 100 fills the bar).
const roundHealth = (p) => healthBar({ ...p, maxHealth: p.maxHealth || Math.max(100, p.currentHealth ?? 0) });

// GRID writes Dota 2 hero names in lower case ("queen of pain"). Names that already have capitals are left alone.
const heroName = (p) => {
  const n = p.character?.name;
  if (!n || n !== n.toLowerCase()) return n;
  return n.replace(/(^|[\s-])([a-z]+)/g, (m, sep, w) => sep + (sep && (w === "of" || w === "the") ? w : w[0].toUpperCase() + w.slice(1)));
};

// Games combined by the "Maps 1+2" tab: first 2 of a best-of-3, first 3 of a best-of-5.
function comboCount(st) {
  const n = Number(/(\d+)/.exec(st.format ?? "")?.[1]);
  if (n === 3) return 2;
  if (n === 5) return 3;
  return 0;
}

function comboGames(st) {
  const n = comboCount(st);
  return n ? (st.games ?? []).slice(0, n).filter((g) => g.started) : [];
}

// Sum per-game player stats across the combined games, matched by team and player id.
function comboTeams(games) {
  const SUM = ["kills", "deaths", "killAssistsGiven", "headshots", "damageDealt"];
  const teams = new Map();
  for (const g of games) {
    for (const t of g.teams ?? []) {
      const cur = teams.get(t.id) ?? { id: t.id, name: t.name, players: new Map() };
      for (const p of t.players ?? []) {
        const acc = cur.players.get(p.id) ?? { id: p.id, name: p.name };
        for (const k of SUM) if (p[k] != null) acc[k] = (acc[k] ?? 0) + p[k];
        cur.players.set(p.id, acc);
      }
      teams.set(t.id, cur);
    }
  }
  return [...teams.values()].map((t) => ({ ...t, players: [...t.players.values()] }));
}

const agentName = (p) => (p.character?.name ? p.character.name.charAt(0).toUpperCase() + p.character.name.slice(1) : null);

// Column headers and rows for one team's players, by game and tab. Valorant's headshot count
// is headshot hits (it can exceed kills), so it is left out rather than shown as a pair.
// Some CS2 names carry badge prefixes from the match server, e.g. "⑳ ⦻ ★ proSHOW". Drop leading
// tokens that have no letters or decimal digits; a name made only of symbols is left as is.
function cleanName(name) {
  if (typeof name !== "string") return name;
  const parts = name.trim().split(/\s+/);
  let i = 0;
  while (i < parts.length - 1 && !/[\p{L}\p{Nd}]/u.test(parts[i])) i++;
  const out = parts.slice(i).join(" ");
  return out && /[\p{L}\p{Nd}]/u.test(out) ? out : name;
}

function teamData(game, view, players) {
  let sorted = (players ?? []).map((p) => ({ ...p, name: cleanName(p.name) })).sort((a, b) => (b.kills ?? 0) - (a.kills ?? 0));
  if (game === "dota2") sorted = window.DotaRoles.order(sorted); // by role where it is known
  if (game === "valorant") {
    if (view === "combo") return { headers: ["Player", "K", "D", "A", "DMG", "FB", "OP"], rows: sorted.map((p) => [p.name, p.kills, p.deaths, p.killAssistsGiven, p.damageDealt, p.fb, p.awp]) };
    if (view === "total") return { headers: ["Player", "K", "D", "A", "FB", "OP"], rows: sorted.map((p) => [p.name, p.kills, p.deaths, p.killAssistsGiven, p.fb, p.awp]) };
    return {
      headers: ["Player", "Agent", "K", "D", "A", "DMG", "FB", "OP", "Credits", "Loadout", "Health"],
      rows: sorted.map((p) => [p.name, agentName(p), p.kills, p.deaths, p.killAssistsGiven, p.damageDealt, p.fb, p.awp, p.money, p.loadoutValue, roundHealth(p)]),
    };
  }
  if (view === "combo") {
    return game === "cs2"
      ? { headers: ["Player", "K(HS)", "D", "A", "DMG", "FB", "AWP"], rows: sorted.map((p) => [p.name, kHs(p), p.deaths, p.killAssistsGiven, p.damageDealt, p.fb, p.awp]) }
      : { headers: ["Player", "K", "D", "A"], rows: sorted.map((p) => [p.name, p.kills, p.deaths, p.killAssistsGiven]) };
  }
  if (view === "total") {
    return game === "cs2"
      ? { headers: ["Player", "K(HS)", "D", "A", "FB", "AWP"], rows: sorted.map((p) => [p.name, kHs(p), p.deaths, p.killAssistsGiven, p.fb, p.awp]) }
      : { headers: ["Player", "K", "D", "A"], rows: sorted.map((p) => [p.name, p.kills, p.deaths, p.killAssistsGiven]) };
  }
  if (game === "cs2") {
    return {
      headers: ["Player", "K(HS)", "D", "A", "DMG", "FB", "AWP", "Money", "Health"],
      rows: sorted.map((p) => [p.name, kHs(p), p.deaths, p.killAssistsGiven, p.damageDealt, p.fb, p.awp, p.money, roundHealth(p)]),
    };
  }
  return {
    headers: ["Player", "Hero", "K", "D", "A", "Net worth", "XP", "Health"],
    rows: sorted.map((p) => [p.name, heroName(p), p.kills, p.deaths, p.killAssistsGiven, p.netWorth, p.experiencePoints, healthBar(p)]),
  };
}

// One compact boxscore: a single table with shared column headers and a header row per team,
// so both teams line up and the whole thing fits in one screenshot.
function boxscore(game, view, teams, series) {
  const data = (teams ?? []).map((t) => ({ t, d: teamData(game, view, t.players) }));
  const headers = data[0]?.d.headers ?? [];
  const cls = headers.map((h) => (TEXT_COLS.has(h) ? "txt" : "num"));
  // A table with only a few stats (a Dota 2 series total, say) gets an empty last column that soaks up the spare width:
  // the stats stay next to the names while the row backgrounds still run to the edge.
  const narrow = game === "dota2" && headers.length <= 6;
  const tbl = el("table", "stats box" + (narrow ? " narrow" : ""));
  const head = el("tr");
  headers.forEach((h, i) => head.append(el("th", cls[i], h)));
  if (narrow) head.append(el("th", "fill"));
  const thead = el("thead");
  thead.append(head);
  tbl.append(thead);
  data.forEach(({ t, d }, ti) => {
    const body = el("tbody", "team-" + (ti % 2 ? "b" : "a") + (t.won ? " won" : ""));
    const tr = el("tr", "team-row");
    const td = el("td");
    td.colSpan = headers.length + (narrow ? 1 : 0);
    const line = el("div", "team-line");
    line.append(teamLabel(series, t));
    if (t.score != null) line.append(el("span", "team-score", String(t.score)));
    td.append(line);
    tr.append(td);
    body.append(tr);
    d.rows.forEach((r) => {
      const row = el("tr");
      r.forEach((c, i) => {
        const cell = el("td", cls[i], c instanceof Node ? null : fmt(c));
        if (c instanceof Node) cell.append(c);
        row.append(cell);
      });
      if (narrow) row.append(el("td", "fill"));
      body.append(row);
    });
    tbl.append(body);
  });
  const box = el("div", "boxscore");
  box.append(tbl);
  return box;
}

// CS2 round tracker. Rounds are the game's "segments"; wins are counted from finished
// segments, falling back to the team scores when GRID sends no segments.
function roundBanner(g, updatedAt, game) {
  const rounds = roundsOf(g);
  const done = rounds.filter((s) => s.finished);
  let wins = (g.teams ?? []).map((t) =>
    rounds.length ? done.filter((s) => (s.teams ?? []).find((x) => x.id === t.id)?.won).length : t.score ?? 0
  );
  let played = rounds.length ? done.length : wins.reduce((a, b) => a + b, 0);
  // Cito's live round and map score, when it covers this map and is at least as far along as GRID.
  const cito = g.cito?.scores && !g.finished ? g.cito : null;
  if (cito) { wins = cito.scores; played = Math.max(0, (cito.round ?? cito.scores.reduce((a, b) => a + b, 0) + 1) - 1); }
  const banner = el("div", "round-banner" + (g.finished ? "" : " live"));
  // Round timer only, counting down like the game's own. Cito sends the time left. GRID only says when the open
  // round started, so the time left is worked out from the round's length as of GRID's snapshot; it can't tell
  // whether the bomb or spike is down, so it rests at 0:00 until the round ends. GRID's game clock is the
  // whole map's time and is not shown.
  const open = rounds.find((s) => s.started && !s.finished && s.startedAt);
  const snap = updatedAt ? Date.parse(updatedAt) : NaN;
  const sinceStart = open && Number.isFinite(snap) ? Math.max(0, (snap - Date.parse(open.startedAt)) / 1000) : null;
  const label = el("span", "round-label", g.finished ? `Final · ${played} rounds` : `Live · Round ${played + 1}`);
  if (cito) {
    // Cito's timer counts down the round, as the game's own clock does; nothing shows between rounds.
    if (cito.left != null) {
      const t = tickSpan(cito.left, -1, "clock");
      t.dataset.min = "0";
      label.append(document.createTextNode(" · "), t);
    }
  } else if (!g.finished && sinceStart != null && sinceStart <= ROUND_MAX_SECONDS) {
    const t = tickSpan(Math.max(0, (ROUND_SECONDS[game] ?? ROUND_SECONDS.cs2) - sinceStart), -1, "clock");
    t.dataset.min = "0";
    renderTick(t);
    label.append(document.createTextNode(" · "), t);
  }
  banner.append(label);
  if (g.cito) banner.append(el("span", "chip cito", "Cito"));
  const [a, b] = g.teams ?? [];
  if (a && b) banner.append(el("span", "round-score", `${a.name} ${wins[0]} – ${wins[1]} ${b.name}`));
  return banner;
}

// Timers tick locally each second between polls. base = seconds at creation, dir = +1/-1/0.
function fmtAge(v) {
  const s = Math.max(0, Math.round(v));
  return s < 90 ? `${s}s ago` : `${Math.floor(s / 60)}m ${s % 60}s ago`;
}

// Longest a CS2 round can run: 1:55 round timer plus the 40s bomb.
const ROUND_MAX_SECONDS = 155;
// Length of a round before the bomb or spike goes down.
const ROUND_SECONDS = { cs2: 115, valorant: 100 };

function renderTick(s) {
  let v = Number(s.dataset.base) + (Number(s.dataset.dir) * (Date.now() - Number(s.dataset.t0))) / 1000;
  if (s.dataset.max) v = Math.min(v, Number(s.dataset.max));
  if (s.dataset.min) v = Math.max(v, Number(s.dataset.min));
  s.textContent = s.dataset.kind === "age" ? fmtAge(v) : fmtClock(v);
}

function tickSpan(base, dir, kind) {
  const s = el("span", "tick");
  Object.assign(s.dataset, { base: String(base), dir: String(dir), kind, t0: String(Date.now()) });
  renderTick(s);
  return s;
}

setInterval(() => document.querySelectorAll(".tick").forEach(renderTick), 1000);

function labelWithClock(text, clock) {
  const label = el("span", "round-label", text);
  if (clock && typeof clock.currentSeconds === "number") {
    const dir = clock.ticking ? (clock.ticksBackwards ? -1 : 1) : 0;
    label.append(document.createTextNode(" · "), tickSpan(clock.currentSeconds, dir, "clock"));
  }
  return label;
}

function fmtClock(secs) {
  const sign = secs < 0 ? "-" : "";
  const s = Math.abs(Math.round(secs));
  return `${sign}${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

// Dota 2 scoreboard: team kills, plus the in-game clock when GRID sends one.
function dotaBanner(g, index) {
  const banner = el("div", "round-banner" + (g.finished ? "" : " live"));
  banner.append(labelWithClock(`${g.finished ? "Final" : "Live"} · Map ${index + 1}`, g.finished ? null : g.clock));
  if (g.od) banner.append(el("span", "chip od", "OpenDota"));
  const [a, b] = g.teams ?? [];
  if (a && b) banner.append(el("span", "round-score", `${a.name} ${a.kills ?? a.score ?? 0} – ${b.kills ?? b.score ?? 0} ${b.name}`));
  return banner;
}

// A match that hasn't started: when it is due, and what will appear here once it is under way.
function pregameBanner(series, game) {
  const banner = el("div", "round-banner pre");
  banner.append(el("span", "round-label", "Not started · " + startLabel(series.startTimeScheduled, Date.now())));
  banner.append(el("span", "round-score", `This page updates by itself. When the match goes live you'll see ${roundBased(game) ? "the live indicator, round and round timer" : "the live indicator and map clock"} here.`));
  return banner;
}

// " · haven" after "Map 1". Dota 2 has a single map, whose name only repeats the game's title.
const mapLabel = (g) => (g?.map?.name && !/defense of the ancients|dota/i.test(g.map.name) ? " · " + g.map.name : "");

// Which tab is showing, as a caption that also appears in the saved image.
function viewLabel(st, view) {
  const g = typeof view === "number" ? st.games?.[view] : null;
  const text = view === "total" ? "Series total"
    : view === "combo" ? `Maps 1-${comboGames(st).length}`
    : `Map ${view + 1}${mapLabel(g)}`;
  return el("div", "view-label", text);
}

// "Copy image" and "Save image" for the scoreboard + boxscore (the tabs and buttons are left out).
function captureButtons(node, st, view) {
  const box = el("span", "cap-actions");
  const copy = el("button", "cap-btn", "Copy image");
  const save = el("button", "cap-btn", "Save image");
  copy.type = save.type = "button";
  const flash = (b, text, ms = 1800) => {
    const old = b.textContent;
    b.textContent = text;
    setTimeout(() => { b.textContent = old; }, ms);
  };
  const blobPromise = async () => {
    if (!window.htmlToImage) throw new Error("image tool not loaded");
    node.classList.add("capturing");
    try {
      const dataUrl = await window.htmlToImage.toPng(node, {
        pixelRatio: 2,
        skipFonts: true,
        backgroundColor: getComputedStyle(document.body).backgroundColor,
        filter: (n) => !(n.classList && n.classList.contains("tabs")),
      });
      return await (await fetch(dataUrl)).blob();
    } finally {
      node.classList.remove("capturing");
    }
  };
  const fileName = () => {
    const names = (st.teams ?? []).map((t) => t.name).filter(Boolean).join(" vs ");
    const part = view === "total" ? "series" : view === "combo" ? "maps" : `map-${view + 1}`;
    return (`${names} ${part}`.trim() || "boxscore").replace(/[^\w\- ]+/g, "").replace(/\s+/g, "-") + ".png";
  };
  const download = (blob) => {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = fileName();
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  };
  copy.addEventListener("click", async () => {
    flash(copy, "Working…", 4000);
    try {
      if (navigator.clipboard && window.ClipboardItem) {
        await navigator.clipboard.write([new ClipboardItem({ "image/png": blobPromise() })]);
        copy.textContent = "Copied ✓";
      } else {
        download(await blobPromise());
        copy.textContent = "Saved (copy not supported)";
      }
    } catch (err) {
      console.warn("copy failed", err);
      copy.textContent = "Couldn't copy";
    }
    setTimeout(() => { copy.textContent = "Copy image"; }, 2200);
  });
  save.addEventListener("click", async () => {
    save.textContent = "Working…";
    try {
      download(await blobPromise());
      save.textContent = "Saved ✓";
    } catch (err) {
      console.warn("save failed", err);
      save.textContent = "Couldn't save";
    }
    setTimeout(() => { save.textContent = "Save image"; }, 2200);
  });
  box.append(copy, save);
  return box;
}

// Series scoreboard: teams on either side of the maps-won score, with the tournament and status.
function scoreboard(st, series) {
  const [a, b] = st.teams ?? [];
  const forfeit = !!(st.finished && st.forfeited);
  const label = forfeit ? "Forfeit" : st.finished ? "Final" : st.started ? "Live" : "Scheduled";
  const box = el("div", "scoreboard");
  const side = (t, cls) => {
    const d = el("div", "sb-team " + cls + (t?.won ? " won" : ""));
    if (t) d.append(teamLabel(series, t));
    return d;
  };
  const mid = el("div", "sb-mid");
  const score = el("div", "sb-score");
  score.append(el("span", a?.won ? "won" : "", fmt(a?.score)), el("span", "sb-dash", "–"), el("span", b?.won ? "won" : "", fmt(b?.score)));
  const chip = el("span", "chip " + label.toLowerCase(), label);
  const sub = el("div", "sb-sub");
  sub.append(chip);
  if (st.source === "cito") sub.append(el("span", "chip cito", "Cito"));
  sub.append(document.createTextNode([tournamentOf(series), st.format].filter(Boolean).join(" · ")));
  mid.append(score, sub);
  box.append(side(a, "left"), mid, side(b, "right"));
  return box;
}

function renderDetail(st) {
  const { game, view } = selected;
  const wrap = el("section", "detail" + (game === "dota2" ? "" : " wide")); // CS2 / Valorant keep one width on every tab

  const back = el("button", "back", "← Back to matches");
  back.addEventListener("click", closeDetail);
  wrap.append(back);

  const cap = el("div", "capture");
  cap.append(scoreboard(st, selected.series));
  if (st.finished && st.forfeited && !(st.games ?? []).some((g) => g.started)) cap.append(el("p", "forfeit-note", "Forfeit \u2014 no maps were played."));

  const tabs = el("div", "tabs");
  const addTab = (key, text) => {
    const b = el("button", key === view ? "on" : "", text);
    b.addEventListener("click", () => {
      selected.view = key;
      refreshDetail();
    });
    tabs.append(b);
  };
  addTab("total", "Series total");
  const combo = comboGames(st);
  if (combo.length >= 2) addTab("combo", `Maps 1-${combo.length}${combo.length < comboCount(st) || combo.some((g) => !g.finished) ? " (so far)" : ""}`);
  (st.games ?? []).forEach((g, i) => {
    if (g.started) addTab(i, `Map ${i + 1}${mapLabel(g)}${g.finished ? "" : " (live)"}`);
  });
  if (!st.pregame) tabs.append(captureButtons(cap, st, view));
  cap.append(tabs);
  if (st.pregame) cap.append(pregameBanner(selected.series, game));
  cap.append(viewLabel(st, view));
  if (view !== "total" && view !== "combo" && st.games?.[view]) {
    cap.append(roundBased(game) ? roundBanner(st.games[view], st.updatedAt, game) : dotaBanner(st.games[view], view));
  }

  let teams = view === "total" ? st.teams : view === "combo" ? comboTeams(comboGames(st).filter((g) => !g.ph)) : st.games?.[view]?.teams; // ph: GRID sent a placeholder
  if (roundBased(game)) {
    const src = view === "total" ? st.games ?? [] : view === "combo" ? comboGames(st) : [st.games?.[view]].filter(Boolean);
    const ex = roundExtras(src, game === "valorant" ? /^operator$/i : /awp/i);
    const filledView = typeof view === "number" && st.games?.[view]?.citoFill; // Cito has no per-player AWP/Operator kills
    const rosterOnly = typeof view === "number" && !!st.games?.[view]?.cito?.rosterOnly; // Cito lists the players and agents of the live map, no stats yet
    const rosterTotal = (view === "total" || view === "combo") && !!st.citoRosterTotal; // the totals only list the live map's roster so far
    const citoPending = (typeof view === "number" && st.games?.[view]?.citoPending) || rosterOnly || rosterTotal; // a map with no player stats yet
    teams = (teams ?? []).map((t) => ({ ...t, players: (t.players ?? []).map((p) => ({ ...p, fb: citoPending || (ex.get(p.id)?.none && !ex.get(p.id)?.some) ? null : ex.get(p.id)?.fb ?? 0, awp: filledView || citoPending || st.source === "cito" ? null : ex.get(p.id)?.awp ?? 0 })) }));
    // GRID sometimes sends the score and rounds but zero for every player counter. Show dashes
    // and say so instead of presenting a wall of zeros as real stats.
    const all = (teams ?? []).flatMap((t) => t.players ?? []);
    const played = src.some((g) => roundsOf(g).some((r) => r.finished) || (g.teams ?? []).some((t) => t.score > 0));
    if (!citoPending && played && all.length && all.every((p) => !p.kills && !p.deaths && !p.killAssistsGiven && !p.damageDealt)) {
      teams = teams.map((t) => ({ ...t, players: (t.players ?? []).map((p) => ({ ...p, kills: null, deaths: null, killAssistsGiven: null, damageDealt: null, headshots: null })) }));
      cap.append(el("div", "status stats-note", `GRID isn't sending player kills, deaths, assists or damage for ${typeof view === "number" ? "this map" : "this match"}, so those show as –. Scores and rounds are unaffected.`));
    } else if ((view === "total" || view === "combo") && st.source !== "cito") {
      // Finished maps were restored above, but a map in progress whose numbers GRID dropped is left out.
      const lost = src.map((g, i) => ({ g, n: (st.games ?? []).indexOf(g) + 1 })).filter(({ g }) => g.started && !g.finished && gameAllZero(g));
      if (lost.length) cap.append(el("div", "status stats-note", `Map ${lost.map((x) => x.n).join(", ")} is in progress and GRID isn't sending its player stats, so these totals only include finished maps.`));
    }
  }
  const odGame = typeof view === "number" ? st.games?.[view]?.od : null;
  const phGame = typeof view === "number" ? st.games?.[view] : null;
  if (view === "total" || view === "combo") {
    const left = (view === "combo" ? comboGames(st) : st.games ?? []).filter((g) => g.ph).map((g) => st.games.indexOf(g) + 1);
    if (left.length) cap.append(el("div", "status stats-note", `Map ${left.join(", ")} has no player stats yet, so these totals don't include it.`));
  }
  if (phGame?.ph) cap.append(el("div", "status stats-note", (phGame.ph === "lineup"
    ? "GRID isn't sending player stats for this map yet, so they show as –. Players and heroes are from OpenDota."
    : "GRID isn't sending player stats for this map yet, and OpenDota has no lineup for it, so no players are listed.")
    + (odGame && !odGame.ended ? " Kills and clock are from OpenDota." : "")));
  else if (odGame) cap.append(el("div", "status stats-note", odGame.fallback
    ? "GRID has no player stats for this map, so they come from OpenDota."
    : odGame.ended
    ? "OpenDota reports this map is over. GRID's final score and player stats will follow."
    : odGame.noGridStats ? "Kills and clock are from OpenDota. GRID hasn't started sending this map yet, so there are no player stats."
    : "Kills and clock are from OpenDota, which runs about 4 minutes ahead of GRID. Player stats are GRID's and may lag."));
  const cg = typeof view === "number" ? st.games?.[view] : null;
  const sn = game === "valorant" ? "Operator" : "AWP";
  if (st.source === "cito") {
    const noLines = !(teams ?? []).some((t) => (t.players ?? []).length);
    cap.append(el("div", "status stats-note", noLines
      ? (st.citoWhy === "not_stats_eligible" ? "GRID has no data for this match, and Cito only has the final score. It doesn't provide player stats for it."
        : st.finished || cg?.finished ? "Cito doesn't have player stats for this match yet. They appear once it has processed the match." : "Scores are from Cito. Player stats appear once the match is over.")
      : !cg && st.citoRosterTotal ? "Scores, players and agents are from Cito. Player stats appear once a map is over."
      : cg?.cito?.rosterOnly ? "Scores, players and agents are from Cito. Player stats appear once this map is over."
      : `${st.citoNoGrid ? "GRID has no data for this match, so the scores and stats are from Cito. " : "Scores and stats are from Cito. "}DMG is estimated from ADR, and ${sn} kills aren't available.`));
  } else if (cg?.citoFill === "snapshot") cap.append(el("div", "status stats-note", `GRID has no player stats for this map, so they come from the live stats Cito reported when the map ended. Cito's final stats will replace them once processed. FB is Cito's entry kills, DMG is estimated from ADR, and ${sn} kills aren't available.`));
  else if (cg?.citoFill) cap.append(el("div", "status stats-note", `GRID has no player stats for this map, so they come from Cito. DMG is estimated from ADR, and ${sn} kills aren't available.`));
  else if (cg?.citoPending) cap.append(el("div", "status stats-note", "GRID hasn't started sending this map yet, so there are no player stats. The round, timer and map score are from Cito, and player stats will appear once GRID has the map."));
  else if (cg?.cito?.scores && !cg.finished) cap.append(el("div", "status stats-note", "Round, round timer and map score are from Cito, which runs ahead of GRID. Player stats are GRID's and may lag."));
  else if (st.cito?.fallback && (view === "total" || view === "combo")) cap.append(el("div", "status stats-note", `Map ${st.cito.maps.join(", ")} player stats come from Cito, so ${sn} kills only count the other maps.`));
  // What Cito left out for this match, so a dash isn't read as a zero.
  const cp = (teams ?? []).flatMap((t) => t.players ?? []).filter((p) => p.fromCito);
  const pendingView = (typeof view === "number" && (st.games?.[view]?.citoPending || st.games?.[view]?.cito?.rosterOnly)) || ((view === "total" || view === "combo") && !!st.citoRosterTotal);
  if (cp.length && !pendingView) {
    const gaps = [];
    if (cp.every((p) => p.killAssistsGiven == null)) gaps.push("assists");
    if (cp.every((p) => p.headshots == null)) gaps.push("headshots");
    if (cp.every((p) => p.fb == null)) gaps.push("first bloods");
    if (gaps.length) cap.append(el("div", "status stats-note", `Cito has no ${gaps.length > 1 ? gaps.slice(0, -1).join(", ") + " or " + gaps[gaps.length - 1] : gaps[0]} for this match.`));
  }
  cap.append(boxscore(game, view, teams, selected.series));
  if (st.cito?.fallback && st.cito.maps?.length && st.updatedAt) cap.append(el("div", "status cap-foot", `Map ${st.cito.maps.join(", ")} stats from Cito.`));
  if (st.od?.fallback && !st.updatedAt) cap.append(el("div", "status cap-foot", "GRID has no data for this match. Stats from OpenDota."));
  else if (st.od?.fallback && st.od.maps?.length) cap.append(el("div", "status cap-foot", `Map ${st.od.maps.join(", ")} stats from OpenDota.`));
  if (st.updatedAt) {
    const foot = el("div", "status cap-foot", (st.source === "cito" ? "Cito data updated " : "GRID data updated ") + new Date(st.updatedAt).toLocaleTimeString());
    if (!st.finished) foot.append(document.createTextNode(" · "), tickSpan((Date.now() - Date.parse(st.updatedAt)) / 1000, 1, "age"));
    cap.append(foot);
  }
  wrap.append(cap);
  if (DEV && game === "dota2" && !st.finished) wrap.append(odStatusLine(selected.series, st)); // outside the captured image
  return wrap;
}

async function refreshDetail() {
  const list = $("#list");
  const sel = selected;
  try {
    let st = sel.series.cito ? window.Cito.stateFor(sel.series) : detailCache.get(sel.series.id);
    if (!st && !sel.series.cito) {
      // A match still far from its start has nothing to fetch yet: look again every few minutes instead of every poll.
      if (sel.waitingAt && Date.now() - sel.waitingAt < 180e3 && !startsSoon(sel.series)) st = lastDetail.get(sel.series.id)?.st ?? null;
      else {
        const d = await gql(apiPath(sel.game, "/series-state"), Q.withForfeit(Q.seriesDetail, sel.game), { id: sel.series.id });
        if (selected !== sel) return; // closed or switched while loading
        st = keepStats(d.seriesState);
        if (st?.finished) detailCache.set(sel.series.id, st);
        sel.waitingAt = st?.started ? 0 : Date.now();
      }
    }
    if (sel.game === "dota2") window.ODFallback.consider([{ s: sel.series, st }]);
    else if (!sel.series.cito) window.Cito.consider([{ s: sel.series, st }], sel.game);
    const shown = shownOrPre(sel.series, st, sel.game);
    if (!shown) throw new Error("No stats available for this match yet");
    if (sel.game === "dota2") window.DotaRoles.consider(shown);
    lastDetail.set(sel.series.id, { st, at: new Date() });
    if (!sel.series.cito) persistLive();
    checkSounds(sel.series.id, shown, sel.game);
    followLive(shown);
    list.replaceChildren(renderDetail(shown));
    $("#updated").textContent = "Updated " + new Date().toLocaleTimeString();
  } catch (err) {
    if (selected !== sel) return;
    const prev = lastDetail.get(sel.series.id);
    const shownPrev = prev && shownOrPre(sel.series, prev.st, sel.game);
    if (shownPrev) {
      // Keep showing the last good stats instead of an error; the next poll retries.
      const view = renderDetail(shownPrev);
      view.prepend(el("p", "error", `Reconnecting… showing stats from ${prev.at.toLocaleTimeString()}`));
      list.replaceChildren(view);
      return;
    }
    const back = el("button", "back", "← Back to matches");
    back.addEventListener("click", closeDetail);
    list.replaceChildren(back, el("p", "error", "Couldn't load player stats: " + err.message));
  }
}

function openDetail(series, push = true) {
  selected = { series, game: active, view: "total" };
  if (push && location.hash !== matchHash(active, series)) history.pushState(null, "", matchHash(active, series));
  seenCounts.delete(series.id); // start fresh so reopening a match never rings for what was missed
  syncToolbar();
  // Clear the list straight away: until the match's stats arrive, the old list must not stay on screen under the new page.
  clearTimeout(loadingTimer);
  const list = $("#list");
  list.replaceChildren();
  window.scrollTo(0, 0);
  loadingTimer = setTimeout(() => {
    if (!selected || list.children.length) return;
    const back = el("button", "back", "← Back to matches");
    back.addEventListener("click", closeDetail);
    const box = el("div", "detail");
    box.setAttribute("role", "status");
    box.setAttribute("aria-label", "Loading the match");
    const sk = el("div", "sk detail-sk");
    sk.append(el("p", "sk-busy", "Busy \u2014 retrying shortly\u2026"));
    box.append(back, sk);
    list.replaceChildren(box);
  }, 300);
  start();
}

function closeDetail(fromHistory) {
  selected = null;
  if (fromHistory !== true && parseHash()) history.pushState(null, "", listUrl());
  syncToolbar();
  renderRows();
  start();
}

// ---- Sound alerts: pop on a finished round, bell on a finished map ----
// Only for the match open in the detail view, never from the match list. Each new state is
// compared with the last one seen while the match was open, so nothing plays when it is opened.
const seenCounts = new Map(); // series id -> { maps, rounds }
function checkSounds(seriesId, st, game) {
  if (!st || !window.SOUND) return;
  const games = st.games ?? [];
  const maps = games.filter((g) => g.finished).length;
  const rounds = roundBased(game) ? games.reduce((n, g) => n + roundsOf(g).filter((r) => r.finished).length, 0) : null;
  const prev = seenCounts.get(seriesId);
  seenCounts.set(seriesId, { maps, rounds: rounds ?? prev?.rounds ?? null });
  if (!prev || document.hidden) return;
  if (maps > prev.maps) window.SOUND.bell();
  else if (rounds != null && prev.rounds != null && rounds > prev.rounds) window.SOUND.pop();
}

// Finished series never change, so fetch each once and remember it across page loads. Without
// this, every refresh starts cold and the 8-request budget below leaves most finished matches
// showing as "no data" for a few polls.
const FINISHED_KEY = "finishedStates.v1";
const FINISHED_MAX = 300;
const finishedStates = new Map();
try {
  for (const [id, st] of Object.entries(JSON.parse(localStorage.getItem(FINISHED_KEY) || "{}"))) {
    // A finished series with no maps saved before the forfeit flag existed: fetch it again once to learn whether it was a forfeit.
    if (st?.finished && st.forfeited === undefined && !(st.games ?? []).some((g) => g.started)) continue;
    finishedStates.set(id, st);
  }
} catch { /* storage may be blocked or corrupt */ }
function rememberFinished(id, st) {
  finishedStates.set(id, st);
  while (finishedStates.size > FINISHED_MAX) finishedStates.delete(finishedStates.keys().next().value);
  try { localStorage.setItem(FINISHED_KEY, JSON.stringify(Object.fromEntries(finishedStates))); } catch { /* full or blocked */ }
}
// GRID can zero every player counter mid-series, even for maps that already finished. Per-game
// player counters only go up, so for each FINISHED map keep the highest value seen per player in
// this browser, and fall back to it when a later snapshot reports less. Series totals are rebuilt
// from the finished maps only. A map still in progress is never saved or restored: if GRID loses
// its numbers, they are lost rather than mixed into the totals as a half-played map.
const STATS_KEY = "playerStats.v2";
const STATS_MAX = 40;
const STAT_FIELDS = ["kills", "deaths", "killAssistsGiven", "damageDealt", "headshots"];
let statsCache = {};
try { statsCache = JSON.parse(localStorage.getItem(STATS_KEY) || "{}"); } catch { /* blocked or corrupt */ }
function keepStats(st) {
  if (!st?.id || !st.games) return st;
  const mine = (statsCache[st.id] ??= {});
  let changed = false;
  for (const g of st.games) {
    if (!g.finished) continue;
    const seen = (mine[g.id] ??= {});
    for (const t of g.teams ?? []) for (const p of t.players ?? []) {
      const prev = (seen[p.id] ??= {});
      for (const f of STAT_FIELDS) {
        if (typeof p[f] !== "number") continue;
        if (p[f] > (prev[f] ?? 0)) { prev[f] = p[f]; changed = true; }
        else if (p[f] < (prev[f] ?? 0)) p[f] = prev[f];
      }
    }
  }
  for (const t of st.teams ?? []) for (const p of t.players ?? []) {
    for (const f of STAT_FIELDS) {
      if (typeof p[f] !== "number") continue;
      const sum = st.games.reduce((n, g) => n + (g.finished ? mine[g.id]?.[p.id]?.[f] ?? 0 : 0), 0);
      if (sum > p[f]) p[f] = sum;
    }
  }
  if (changed) {
    const ids = Object.keys(statsCache);
    while (ids.length > STATS_MAX) delete statsCache[ids.shift()];
    try { localStorage.setItem(STATS_KEY, JSON.stringify(statsCache)); } catch { /* full or blocked */ }
  }
  return st;
}
const lastStates = new Map(); // last known state per series, used when a fetch fails
const lastStateAt = new Map(); // series id -> when that state was received

// A page refresh used to forget every live series. If GRID then answered with nothing (it does this for a
// minute or two between maps) the match dropped to "no data yet". So the last state of each series that is
// under way is kept in this browser for a few hours and used until GRID answers again. The open match's
// full stats are kept too, for the "Reconnecting…" view.
const LIVE_KEY = "liveStates.v1";
const LIVE_DETAIL_KEY = "liveDetail.v1";
const LIVE_TTL_MS = 3 * 3600e3;
const LIVE_MAX = 40;
const LIVE_DETAIL_MAX = 3;
const LIVE_DETAIL_BYTES = 150_000;
let persistedAt = 0;
function readStore(key) {
  try { return JSON.parse(localStorage.getItem(key) || "{}"); } catch { return {}; }
}
for (const [id, v] of Object.entries(readStore(LIVE_KEY))) {
  if (v?.st && !v.st.finished && Date.now() - v.at < LIVE_TTL_MS) { lastStates.set(id, v.st); lastStateAt.set(id, v.at); }
}
for (const [id, v] of Object.entries(readStore(LIVE_DETAIL_KEY))) {
  if (v?.st && !v.st.finished && Date.now() - v.at < LIVE_TTL_MS) lastDetail.set(id, { st: v.st, at: new Date(v.at) });
}
function persistLive(force) {
  if (!force && Date.now() - persistedAt < 15e3) return;
  persistedAt = Date.now();
  const out = {};
  const live = [...lastStates].filter(([id, st]) => st?.started && !st.finished && Date.now() - (lastStateAt.get(id) ?? 0) < LIVE_TTL_MS)
    .sort((a, b) => (lastStateAt.get(b[0]) ?? 0) - (lastStateAt.get(a[0]) ?? 0)).slice(0, LIVE_MAX);
  for (const [id, st] of live) out[id] = { at: lastStateAt.get(id), st };
  const det = {};
  const open = [...lastDetail].filter(([id, d]) => d.st?.started && !d.st.finished && Date.now() - d.at < LIVE_TTL_MS)
    .sort((a, b) => b[1].at - a[1].at).slice(0, LIVE_DETAIL_MAX);
  for (const [id, d] of open) {
    const v = { at: +d.at, st: d.st };
    if (JSON.stringify(v).length <= LIVE_DETAIL_BYTES) det[id] = v;
  }
  try {
    localStorage.setItem(LIVE_KEY, JSON.stringify(out));
    localStorage.setItem(LIVE_DETAIL_KEY, JSON.stringify(det));
  } catch { /* full or blocked: the stats just aren't kept across a refresh */ }
}
// The match list of each game is kept in this browser too, so opening the page or switching tabs shows the
// last list at once while the fresh one loads. Only the schedule is saved; the stats come from the finished and
// live copies above, and everything is replaced as soon as the new list arrives.
const LIST_KEY = "listSnap.v1";
const LIST_TTL_MS = 2 * 3600e3;
function saveList(game, series) {
  try {
    const all = readStore(LIST_KEY);
    all[game] = { at: Date.now(), series };
    localStorage.setItem(LIST_KEY, JSON.stringify(all));
  } catch { /* full or blocked: the list just isn't kept */ }
}
// Show the saved list for the current game. Returns true if there was one.
function showSavedList() {
  const v = readStore(LIST_KEY)[active];
  if (!v || !Array.isArray(v.series) || !v.series.length || Date.now() - v.at > LIST_TTL_MS) return false;
  const now = Date.now();
  lastRows = v.series.map((s) => {
    const st = finishedStates.get(s.id) ?? lastStates.get(s.id) ?? null;
    return { s, st, k: statusOf(s, st, now) };
  });
  syncToolbar();
  renderRows();
  if (!selected) $("#updated").textContent = "Showing the list saved at " + new Date(v.at).toLocaleTimeString() + ", refreshing…";
  return true;
}
const noFeed = new Map(); // series id -> when GRID last answered with no state at all (no data feed)
const NO_FEED_RECHECK_MS = 5 * 60e3;
// GRID sometimes answers with no state for a minute or two (typically between maps), so a series that is
// due around now is asked again quickly, then less often if GRID keeps saying nothing. Series that
// were due long ago, which GRID probably never covers, only get the slow 5 minute check.
const RECENT_DUE_MS = 3 * 3600e3;
const QUICK_RECHECK_MS = [45e3, 105e3]; // after the 1st and 2nd empty answer in a row (just under a poll or two)
const noFeedMisses = new Map(); // series id -> empty answers in a row
function recheckMs(series, now) {
  if (now - new Date(series.startTimeScheduled).getTime() > RECENT_DUE_MS) return NO_FEED_RECHECK_MS;
  return QUICK_RECHECK_MS[(noFeedMisses.get(series.id) ?? 1) - 1] ?? NO_FEED_RECHECK_MS;
}

function statusOf(series, state, now) {
  if (state?.finished) return "final";
  if (state?.started) return "live";
  const due = new Date(series.startTimeScheduled).getTime();
  if (due > now) return "upcoming";
  // Well past its slot and GRID either never started it or has no state for it at all (e.g. the
  // series isn't covered or was moved): keep it out of "Starting soon". A failed fetch stays
  // "live?" because we can't tell yet.
  const answered = state ? !state.started : noFeed.has(series.id);
  return answered && now - due > OVERDUE_MS ? "late" : "live?";
}

// GRID rate-limits per key (20-40 requests/min by default), so cap new fetches per refresh
// and run them a few at a time. Anything skipped is picked up on the next poll.
const MAX_FETCHES_PER_REFRESH = 12;
const CONCURRENCY = 3;
const lastFetched = new Map(); // series id -> when its state was last requested
// A series can be finished (forfeited) long before its slot. GRID's state for matches that haven't started is
// only worth a slow look: every 15 minutes, for matches in the next 36 hours, after everything live or due.
const SWEEP_MS = 15 * 60e3;
const SWEEP_HORIZON_MS = 36 * 3600e3;

// Order the fetches so the budget is shared. Matches we have never heard back about (a card stuck on
// "Checking for result") alternate with matches already being tracked, which go least-recently-fetched
// first so they take turns. Otherwise a lot of live matches use the whole budget and the unchecked
// ones never get a turn.
function fetchOrder(series, now) {
  const start = (s) => new Date(s.startTimeScheduled).getTime();
  const free = [], unknown = [], tracked = [], sweep = [];
  for (const s of series) {
    if (finishedStates.has(s.id) || (noFeed.get(s.id) && now - noFeed.get(s.id) < recheckMs(s, now))) free.push(s);
    else if (start(s) > now + 15 * 60e3) (start(s) < now + SWEEP_HORIZON_MS ? sweep : free).push(s);
    else if (lastStates.has(s.id)) tracked.push(s);
    else unknown.push(s);
  }
  sweep.sort((a, b) => (lastFetched.get(a.id) ?? 0) - (lastFetched.get(b.id) ?? 0) || start(a) - start(b));
  unknown.sort((a, b) => start(b) - start(a));
  tracked.sort((a, b) => (lastFetched.get(a.id) ?? 0) - (lastFetched.get(b.id) ?? 0));
  const mixed = [];
  for (let i = 0; i < Math.max(unknown.length, tracked.length); i++) {
    if (i < unknown.length) mixed.push(unknown[i]);
    if (i < tracked.length) mixed.push(tracked[i]);
  }
  return [...free, ...mixed, ...sweep];
}

async function mapLimit(items, limit, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) await fn(items[i++]);
  }));
}

// Series that need a state request this refresh: not already finished, not starting more than
// 15 minutes from now (no state yet), and not a series GRID recently said it has no state for.
function wantsFetch(series, now) {
  if (finishedStates.has(series.id)) return false;
  const due = new Date(series.startTimeScheduled).getTime();
  if (due > now + 15 * 60e3) return due < now + SWEEP_HORIZON_MS && now - (lastFetched.get(series.id) ?? 0) >= SWEEP_MS;
  const missed = noFeed.get(series.id);
  return !(missed && now - missed < recheckMs(series, now));
}

// Record a freshly fetched state (null when GRID has none) and return what to show for the series.
function settleState(series, raw, now) {
  const st = keepStats(raw);
  if (st?.finished) rememberFinished(series.id, st);
  // A missing state mid-match (e.g. between maps) must not make a live match vanish.
  if (!st && new Date(series.startTimeScheduled).getTime() > now + 15 * 60e3) return lastStates.get(series.id) ?? null; // a slow look ahead found nothing: not a missed feed
  if (!st) {
    if (!lastStates.has(series.id)) {
      noFeed.set(series.id, now);
      noFeedMisses.set(series.id, (noFeedMisses.get(series.id) ?? 0) + 1);
    }
    return lastStates.get(series.id) ?? null;
  }
  noFeed.delete(series.id);
  noFeedMisses.delete(series.id);
  lastStates.set(series.id, st);
  lastStateAt.set(series.id, Date.now());
  return st;
}

// One request can ask for several series at once (aliased seriesState fields), which keeps a cold
// start well inside GRID's rate limit. If GRID ever refuses a batch, fall back to single requests
// for a while.
const BATCH_SIZE = 10;
const BATCH_BUDGET = 30; // series per refresh when batching
let batchOffUntil = 0;

async function loadStates(series, now) {
  const out = new Map();
  const batching = Date.now() >= batchOffUntil;
  const take = fetchOrder(series, now).filter((s) => wantsFetch(s, now)).slice(0, batching ? BATCH_BUDGET : MAX_FETCHES_PER_REFRESH);
  for (const s of take) lastFetched.set(s.id, now);
  const path = apiPath(active, "/series-state");
  const single = async (s) => {
    try {
      const d = await gql(path, Q.withForfeit(Q.seriesState, active), { id: s.id });
      out.set(s.id, settleState(s, d.seriesState, now));
    } catch {
      out.set(s.id, lastStates.get(s.id) ?? null);
    }
  };
  if (!batching) { await mapLimit(take, CONCURRENCY, single); return out; }
  const chunks = [];
  for (let i = 0; i < take.length; i += BATCH_SIZE) chunks.push(take.slice(i, i + BATCH_SIZE));
  await mapLimit(chunks, CONCURRENCY, async (chunk) => {
    if (!chunk.every((s) => /^\d+$/.test(s.id))) return mapLimit(chunk, 1, single);
    try {
      const d = await gql(path, Q.withForfeit(Q.seriesStates(chunk.map((s) => s.id)), active), {});
      chunk.forEach((s, i) => out.set(s.id, settleState(s, d?.["s" + i], now)));
    } catch {
      batchOffUntil = Date.now() + 10 * 60e3;
      await mapLimit(chunk, 1, single);
    }
  });
  return out;
}

// GRID returns at most 50 series per request, oldest first, so a busy day would lose its
// latest matches. When a window comes back full, split it in half and merge the pieces.
const SERIES_PAGE = 50;
async function fetchSeriesWindow(path, titleId, fromMs, toMs, depth = 0) {
  const data = await gql(path, Q.seriesList, {
    titleId,
    from: new Date(fromMs).toISOString(),
    to: new Date(toMs).toISOString(),
  });
  const nodes = data.allSeries.edges.map((e) => e.node);
  if (nodes.length < SERIES_PAGE || depth >= 4 || toMs - fromMs < 30 * 60e3) return nodes;
  const mid = Math.floor((fromMs + toMs) / 2);
  const first = await fetchSeriesWindow(path, titleId, fromMs, mid, depth + 1);
  const second = await fetchSeriesWindow(path, titleId, mid, toMs, depth + 1);
  const seen = new Set();
  return [...first, ...second].filter((s) => (seen.has(s.id) ? false : (seen.add(s.id), true)));
}

async function refresh() {
  if (selected) return refreshDetail();
  const list = $("#list");
  const game = active; // the tab this refresh is for: the user may switch tabs while it is in flight
  if (game === "valorant") window.Cito.poll(); // Cito's lists load alongside GRID's, not after it
  try {
    const ids = await resolveTitles();
    if (active !== game) return;
    if (!ids[game]) {
      list.replaceChildren(el("p", "error", "This GRID key can't see that title. Check your access tier."));
      return;
    }
    const now = Date.now();
    const midnight = new Date();
    midnight.setHours(0, 0, 0, 0);
    const all = await fetchSeriesWindow(apiPath(game, "/central-data"), ids[game], midnight.getTime(), Math.ceil((now + 24 * 3600e3) / 600e3) * 600e3); // end rounded to 10 min so viewers share the Worker cache
    // Hide GRID test games: LOOPFEED ones even if the server-side type filter let one through, and GRID's own GRID-TEST matches.
    const series = all.filter((s) => s.type !== "LOOPFEED" && !isGridTest(s));
    if (active !== game) return; // switched tabs while the list was loading: this list is for the other game
    const fetched = await loadStates(series, now);
    persistLive();
    if (active !== game) return;
    const states = series.map((s) => finishedStates.get(s.id) ?? (fetched.has(s.id) ? fetched.get(s.id) : wantsFetch(s, now) ? lastStates.get(s.id) ?? null : null));
    lastRows = series.map((s, i) => ({ s, st: states[i], k: statusOf(s, states[i], now) }));
    gridReady.add(game);
    saveList(game, series);
    if (game === "dota2") window.ODFallback.consider(lastRows);
    else if (game === "cs2" || game === "valorant") { window.Cito.consider(lastRows, game); window.Cito.poll(); }
    syncToolbar();
    renderRows();
    // A link to a match the list doesn't carry: give up after a few lists and show the list.
    if (pendingDeep && !selected && ++deepTries >= 4) { pendingDeep = null; if (parseHash()) history.replaceState(null, "", listUrl()); }
    $("#updated").textContent = "Updated " + new Date().toLocaleTimeString();
  } catch (err) {
    // Keep the cards already on screen; the next poll retries.
    gridReady.add(game);
    if (list.querySelector(".card")) $("#updated").textContent = "Update failed, retrying… (last good data shown)";
    else list.replaceChildren(el("p", "error", "Couldn't load scores: " + err.message));
  }
}

function start() {
  clearInterval(timer);
  refresh();
  timer = setInterval(() => { if (!document.hidden) refresh(); }, selected ? (selected.game === "valorant" ? VALORANT_DETAIL_POLL_MS : DETAIL_POLL_MS) : POLL_MS);
}

function setGame(g, run = true) {
  active = g;
  selected = null;
  lastRows = [];
  listFilter.tournament = "";
  syncToolbar();
  document.querySelectorAll("button[data-game]").forEach((x) => x.classList.toggle("on", x.dataset.game === g));
  quietUntil = Date.now() + 8000;
  gridReady.delete(g);
  showCachedOrLoading();
  if (run) start();
}
document.querySelectorAll("button[data-game]").forEach((b) =>
  b.addEventListener("click", () => {
    pendingDeep = null;
    if (parseHash()) history.pushState(null, "", listUrl());
    setGame(b.dataset.game);
  })
);
// Back/Forward between the list and a match.
window.addEventListener("popstate", () => {
  const d = parseHash();
  if (!d) { pendingDeep = null; if (selected) closeDetail(true); return; }
  if (selected && selected.series.id === d.id) return;
  pendingDeep = d;
  deepTries = 0;
  setGame(d.game);
});
if (pendingDeep) setGame(pendingDeep.game, false); // opened from a match link: start on that game's tab
else showCachedOrLoading();
start();

// Background tabs make no requests; catch up as soon as the tab is visible again.
document.addEventListener("visibilitychange", () => { if (!document.hidden) refresh(); });

// ---- OpenDota overlay (Dota 2 only) ----
// Poll OpenDota only while a Dota 2 series is live or about to start, or its match is open.
window.ODOverlay.want = () => {
  if (selected) {
    const st = lastDetail.get(selected.series.id)?.st;
    return selected.game === "dota2" && !st?.finished && (!!st?.started || startsSoon(selected.series)); // not hours before the start
  }
  if (active !== "dota2") return false;
  const now = Date.now();
  return lastRows.some((r) => r.k === "live" || r.k === "live?" || (r.k === "upcoming" && new Date(r.s.startTimeScheduled) - now < 20 * 60e3));
};
window.ODOverlay.onChange = () => {
  if (selected) {
    if (selected.game !== "dota2") return;
    const prev = lastDetail.get(selected.series.id);
    if (!prev) return refreshDetail(); // nothing was shown yet; OpenDota's data may fill it now
    const shown = shownOrPre(selected.series, prev.st, selected.game);
    if (!shown) return;
    checkSounds(selected.series.id, shown, selected.game);
    followLive(shown);
    $("#list").replaceChildren(renderDetail(shown));
  } else if (active === "dota2") renderRows();
};
window.ODFallback.onChange = window.ODOverlay.onChange;
window.DotaRoles.onChange = window.ODOverlay.onChange;
document.querySelectorAll("[data-dev-only]").forEach((e) => { e.hidden = !DEV; });
document.querySelectorAll("[data-od-toggle]").forEach((b) =>
  b.addEventListener("click", () => {
    window.ODOverlay.set(!window.ODOverlay.on);
    syncToolbar();
    window.ODOverlay.onChange();
    window.ODOverlay.poll();
  })
);
window.ODOverlay.start();

// ---- Cito (CS2 and Valorant) ----
// Poll Cito's live feed only for the game on screen: CS2 while a match is live or about to start (or
// its match is open), Valorant while its tab is open (Cito may list live matches GRID doesn't).
window.Cito.want = () => {
  if (selected) {
    if (selected.series.cito) return "valorant";
    const st = lastDetail.get(selected.series.id)?.st;
    return selected.game === "cs2" && !st?.finished && (!!st?.started || startsSoon(selected.series)) ? "cs2" : null;
  }
  if (active === "valorant") return "valorant";
  if (active !== "cs2") return null;
  const now = Date.now();
  return lastRows.some((r) => r.k === "live" || r.k === "live?" || (r.k === "upcoming" && new Date(r.s.startTimeScheduled) - now < 20 * 60e3)) ? "cs2" : null;
};
window.Cito.onChange = () => {
  if (selected) {
    if (selected.game !== "cs2" && selected.game !== "valorant") return;
    const prev = lastDetail.get(selected.series.id);
    if (!prev) return refreshDetail();
    const base = selected.series.cito ? window.Cito.stateFor(selected.series) : prev.st;
    const shown = shownOrPre(selected.series, base, selected.game);
    if (!shown) return;
    if (selected.series.cito) lastDetail.set(selected.series.id, { st: base, at: new Date() });
    checkSounds(selected.series.id, shown, selected.game);
    followLive(shown);
    $("#list").replaceChildren(renderDetail(shown));
  } else if (active === "valorant" && !gridReady.has("valorant") && !lastRows.length) return; // wait for GRID's list so no match shows twice
  else if (active === "cs2" || active === "valorant") renderRows();
};
window.Cito.start();
