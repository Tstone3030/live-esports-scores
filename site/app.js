const { WORKER_URL, POLL_MS } = window.CONFIG;
const Q = window.QUERIES;
const GAMES = {
  dota2: /\bdota\s?2\b|defense of the ancients 2/i,
  cs2: /\bcs\s?2\b|counter-?strike\s?2/i,
};
let active = "dota2";
let timer;
let titleIds = null; // { dota2: "id", cs2: "id" } - resolved once from Central Data

async function gql(path, query, variables = {}) {
  const res = await fetch(WORKER_URL + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables }),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok || !json) throw new Error(`${path} ${res.status}`);
  if (json.errors) throw new Error(json.errors.map((e) => e.message).join("; "));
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

function card(series, state) {
  const c = el("article", "card");
  c.append(el("div", "meta", [series.tournament?.nameShortened, series.format?.nameShortened].filter(Boolean).join(" · ")));

  const teams = state?.teams?.length
    ? state.teams
    : (series.teams ?? []).map((t) => ({ name: t.baseInfo?.name, score: "–" }));
  teams.forEach((t) => {
    const row = el("div", "team" + (t.won ? " won" : ""));
    row.append(el("span", "name", t.name ?? "TBD"), el("span", "score", String(t.score ?? "–")));
    c.append(row);
  });

  let status = "Scheduled";
  if (state?.finished) status = "Final";
  else if (state?.started) status = "Live";
  const s = el("div", "status " + status.toLowerCase(), status);
  if (status === "Scheduled") s.textContent += " · " + new Date(series.startTimeScheduled).toLocaleString();
  c.append(s);

  (state?.games ?? []).filter((g) => g.started).forEach((g, i) => {
    const line = (g.teams ?? []).map((t) => `${t.name} ${t.score ?? 0}`).join(" – ");
    const where = g.map?.name ? ` (${g.map.name})` : "";
    c.append(el("div", "game", `Game ${i + 1}${where}: ${line}${g.finished ? "" : " • in progress"}`));
  });
  return c;
}

const finishedStates = new Map(); // finished series never change; fetch once

function statusOf(series, state, now) {
  if (state?.finished) return "final";
  if (state?.started) return "live";
  return new Date(series.startTimeScheduled).getTime() <= now ? "live?" : "upcoming";
}

async function stateFor(series, now) {
  if (finishedStates.has(series.id)) return finishedStates.get(series.id);
  // Don't query series that start more than 15 minutes from now; they have no state yet.
  if (new Date(series.startTimeScheduled).getTime() > now + 15 * 60e3) return null;
  try {
    const d = await gql("/series-state", Q.seriesState, { id: series.id });
    const st = d.seriesState;
    if (st?.finished) finishedStates.set(series.id, st);
    return st;
  } catch {
    return null;
  }
}

async function refresh() {
  const list = $("#list");
  try {
    const ids = await resolveTitles();
    if (!ids[active]) {
      list.replaceChildren(el("p", "error", "This GRID key can't see that title. Check your access tier."));
      return;
    }
    const now = Date.now();
    const midnight = new Date();
    midnight.setHours(0, 0, 0, 0);
    const data = await gql("/central-data", Q.seriesList, {
      titleId: ids[active],
      from: midnight.toISOString(),
      to: new Date(now + 24 * 3600e3).toISOString(),
    });
    const series = data.allSeries.edges.map((e) => e.node);
    const states = await Promise.all(series.map((s) => stateFor(s, now)));
    const order = { live: 0, "live?": 0, upcoming: 1, final: 2 };
    const rows = series
      .map((s, i) => ({ s, st: states[i], k: statusOf(s, states[i], now) }))
      .sort((a, b) => order[a.k] - order[b.k] || (a.k === "final"
        ? new Date(b.s.startTimeScheduled) - new Date(a.s.startTimeScheduled)
        : new Date(a.s.startTimeScheduled) - new Date(b.s.startTimeScheduled)));
    list.replaceChildren(...(rows.length ? rows.map((r) => card(r.s, r.st)) : [el("p", "empty", "No series today.")]));
    $("#updated").textContent = "Updated " + new Date().toLocaleTimeString();
  } catch (err) {
    list.replaceChildren(el("p", "error", "Couldn't load scores: " + err.message));
  }
}

function start() {
  clearInterval(timer);
  refresh();
  timer = setInterval(refresh, POLL_MS);
}

document.querySelectorAll("nav button").forEach((b) =>
  b.addEventListener("click", () => {
    active = b.dataset.game;
    document.querySelectorAll("nav button").forEach((x) => x.classList.toggle("on", x === b));
    start();
  })
);
start();
