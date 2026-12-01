const { WORKER_URL, POLL_MS } = window.CONFIG;
const Q = window.QUERIES;
const GAMES = { dota2: /dota/i, cs2: /counter-?strike|cs2/i };
let active = "dota2";
let timer;

async function gql(path, query, variables = {}) {
  const res = await fetch(WORKER_URL + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables }),
  });
  if (!res.ok) throw new Error(`${path} ${res.status}`);
  const json = await res.json();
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

function card(series, state) {
  const c = el("article", "card");
  const head = el("div", "meta", `${series.tournament?.name ?? ""} · ${series.title?.nameShortened ?? ""}`);
  c.append(head);
  const names = (series.teams ?? []).map((t) => t.baseInfo?.name);
  const teams = state?.teams?.length ? state.teams : names.map((name) => ({ name, score: "–" }));
  teams.forEach((t) => {
    const row = el("div", "team" + (t.won ? " won" : ""));
    row.append(el("span", "name", t.name ?? "TBD"), el("span", "score", String(t.score ?? "–")));
    c.append(row);
  });
  const status = !state ? "Scheduled" : state.finished ? "Final" : state.started ? "LIVE" : "Upcoming";
  const s = el("div", "status " + status.toLowerCase(), status);
  if (status === "Scheduled" || status === "Upcoming") {
    s.textContent += " · " + new Date(series.startTimeScheduled).toLocaleString();
  }
  c.append(s);
  (state?.games ?? []).forEach((g) => {
    const line = (g.teams ?? []).map((t) => `${t.name} ${t.score ?? 0}`).join(" – ");
    c.append(el("div", "game", `Game ${g.sequenceNumber}: ${line}`));
  });
  return c;
}

async function refresh() {
  const list = $("#list");
  try {
    const now = Date.now();
    const data = await gql("/central-data", Q.seriesList, {
      from: new Date(now - 6 * 3600e3).toISOString(),
      to: new Date(now + 24 * 3600e3).toISOString(),
    });
    const series = data.allSeries.edges
      .map((e) => e.node)
      .filter((s) => GAMES[active].test(s.title?.name ?? s.title?.nameShortened ?? ""));
    const states = await Promise.all(
      series.map((s) => gql("/series-state", Q.seriesState, { id: s.id }).then((d) => d.seriesState).catch(() => null))
    );
    list.replaceChildren(...(series.length ? series.map((s, i) => card(s, states[i])) : [el("p", "empty", "No series right now.")]));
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
