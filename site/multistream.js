// Multi-stream viewer: Twitch, Kick and YouTube players side by side. No backend.
// Each stream is { p: "twitch" | "kick" | "yt" | "ytch", id: string }.

const MAX_STREAMS = 9;
const STORE_KEY = "multistream.v1";
const PLATFORM = { twitch: "Twitch", kick: "Kick", yt: "YouTube", ytch: "YouTube" };

// Strict patterns: values end up in iframe URLs, so only accept known-safe shapes.
const OK = {
  twitch: /^[A-Za-z0-9_]{2,25}$/,
  kick: /^[A-Za-z0-9_-]{2,40}$/,
  yt: /^[A-Za-z0-9_-]{11}$/,
  ytch: /^UC[A-Za-z0-9_-]{22}$/,
};

const $ = (s) => document.querySelector(s);
let streams = [];
let chosen = null; // id of the arrangement picked for the current number of streams
const tiles = new Map(); // key -> element, kept alive so reordering never reloads a player

const keyOf = (s) => `${s.p}:${s.id}`;
const valid = (s) => s && OK[s.p]?.test(s.id);

// Turn pasted text into a stream, or { error }.
function parseInput(raw) {
  const text = raw.trim();
  if (!text) return { error: "Paste a link or channel first." };
  const named = /^(twitch|kick|youtube|yt)\s*[:/ ]\s*(.+)$/i.exec(text);
  if (named && !/^https?:/i.test(text)) {
    const p = named[1].toLowerCase();
    const id = named[2].trim().replace(/^@/, "");
    if (p === "twitch") return finish({ p: "twitch", id: id.toLowerCase() });
    if (p === "kick") return finish({ p: "kick", id: id.toLowerCase() });
    return parseInput(id.length === 11 ? `https://youtu.be/${id}` : `https://youtube.com/channel/${id}`);
  }
  let url;
  try { url = new URL(/^https?:\/\//i.test(text) ? text : "https://" + text); } catch { return { error: "That doesn't look like a link." }; }
  const host = url.hostname.replace(/^(www|m|player|gaming)\./, "").toLowerCase();
  const parts = url.pathname.split("/").filter(Boolean);
  if (host === "twitch.tv" && parts[0] && !["videos", "directory", "downloads"].includes(parts[0].toLowerCase())) {
    return finish({ p: "twitch", id: parts[0].toLowerCase() });
  }
  if (host === "kick.com" && parts[0] && !["video", "categories"].includes(parts[0].toLowerCase())) {
    return finish({ p: "kick", id: parts[0].toLowerCase() });
  }
  if (host === "youtu.be" && parts[0]) return finish({ p: "yt", id: parts[0] });
  if (host === "youtube.com") {
    if (parts[0] === "watch" && url.searchParams.get("v")) return finish({ p: "yt", id: url.searchParams.get("v") });
    if (["live", "embed", "shorts"].includes(parts[0]) && parts[1]) return finish({ p: "yt", id: parts[1] });
    if (parts[0] === "channel" && parts[1]) return finish({ p: "ytch", id: parts[1] });
    if (parts[0]?.startsWith("@") || parts[0] === "c" || parts[0] === "user") {
      return { error: "YouTube can't embed a channel by its @name. Paste the live video link, or the channel link that looks like youtube.com/channel/UC…" };
    }
  }
  return { error: "Only Twitch, Kick and YouTube links are supported." };
}

function finish(s) {
  return valid(s) ? { stream: s } : { error: "That channel or video ID doesn't look right." };
}

function embedUrl(s) {
  const id = encodeURIComponent(s.id);
  if (s.p === "twitch") {
    const parent = encodeURIComponent(location.hostname || "localhost");
    return `https://player.twitch.tv/?channel=${id}&parent=${parent}&muted=true&autoplay=true`;
  }
  if (s.p === "kick") return `https://player.kick.com/${id}?autoplay=true&muted=true`;
  if (s.p === "yt") return `https://www.youtube.com/embed/${id}?autoplay=1&mute=1&playsinline=1`;
  return `https://www.youtube.com/embed/live_stream?channel=${id}&autoplay=1&mute=1&playsinline=1`;
}

function openUrl(s) {
  const id = encodeURIComponent(s.id);
  if (s.p === "twitch") return `https://www.twitch.tv/${id}`;
  if (s.p === "kick") return `https://kick.com/${id}`;
  if (s.p === "yt") return `https://www.youtube.com/watch?v=${id}`;
  return `https://www.youtube.com/channel/${id}/live`;
}

const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};

function btn(label, title, onClick) {
  const b = el("button", "icon", label);
  b.type = "button";
  b.title = title;
  b.setAttribute("aria-label", title);
  b.addEventListener("click", onClick);
  return b;
}


// ---- Arrangements --------------------------------------------------------------
// An arrangement is a list of row sizes, e.g. [1, 2] = one wide stream on top and two
// below. "t" turns it sideways (columns instead of rows). Streams fill their cells, so
// the page uses all the space the window has.
const MAX_PER_ROW = 5;
const DEFAULT_ROWS = { 1: [1], 2: [2], 3: [1, 2], 4: [2, 2], 5: [2, 3], 6: [3, 3], 7: [3, 4], 8: [4, 4], 9: [3, 3, 3] };

const gcd = (a, b) => (b ? gcd(b, a % b) : a);
const lcm = (a, b) => (a * b) / gcd(a, b);

function balanced(n, k) {
  const base = Math.floor(n / k), extra = n % k;
  if (base < 1) return [];
  const asc = Array.from({ length: k }, (_, i) => base + (i >= k - extra ? 1 : 0));
  return [asc, [...asc].reverse()];
}

function geometry(rows, t) {
  const L = rows.reduce(lcm, 1);
  const rects = [];
  rows.forEach((count, line) => {
    const span = L / count;
    for (let j = 0; j < count; j++) {
      rects.push(t ? { r: j * span + 1, rs: span, c: line + 1, cs: 1 } : { r: line + 1, rs: 1, c: j * span + 1, cs: span });
    }
  });
  return { rects, cols: t ? rows.length : L, rowsN: t ? L : rows.length };
}

function arrangementsFor(n) {
  const cand = [];
  for (let k = 1; k <= Math.min(n, 4); k++) cand.push(...balanced(n, k));
  if (n >= 3) { cand.push([1, n - 1], [n - 1, 1]); }
  if (n >= 4) for (const a of balanced(n - 1, 2)) cand.push([1, ...a], [...a, 1]);
  if (DEFAULT_ROWS[n]) cand.unshift(DEFAULT_ROWS[n]);
  const seen = new Set(), out = [];
  for (const t of [false, true]) {
    for (const rows of cand) {
      if (rows.length > 4 || rows.some((c) => c > MAX_PER_ROW || c < 1) || rows.reduce((a, b) => a + b, 0) !== n) continue;
      const g = geometry(rows, t);
      const sig = g.rects.map((x) => [x.r / g.rowsN, x.rs / g.rowsN, x.c / g.cols, x.cs / g.cols].map((v) => v.toFixed(3)).join(",")).join("|");
      if (seen.has(sig)) continue;
      seen.add(sig);
      out.push({ id: (t ? "t" : "") + rows.join("."), rows, t, ...g });
    }
  }
  return out.slice(0, 14);
}

// ---- Fitting: players keep a 16:9 picture, so a cell with another shape gets black bars.
// For each arrangement we try a few ways of sizing its rows (or columns) and score the
// result by how large the pictures end up. Auto picks the best arrangement for the window.
const GAP = 6, PAD = 6, RATIO = 16 / 9;
const ALPHAS = [0, 0.5, 1]; // 0 = equal tracks, 1 = tracks sized to give every cell the same shape

function stageSize() {
  const wrap = $("#streams");
  return { W: Math.max(1, wrap.clientWidth - 2 * PAD), H: Math.max(1, wrap.clientHeight - 2 * PAD) };
}

function barHeight() {
  return document.querySelector(".tile-bar")?.offsetHeight ?? 27;
}

function trackWeights(a, alpha) {
  const w = a.rows.map((c) => Math.pow(c, -alpha));
  const sum = w.reduce((x, y) => x + y, 0);
  return w.map((x) => x / sum);
}

// Geometric mean of the picture areas: rewards big pictures but also punishes tiny ones.
function scoreFit(a, alpha, W, H, bar) {
  const w = trackWeights(a, alpha);
  const n = a.rows.length;
  let logSum = 0, cells = 0;
  a.rows.forEach((count, i) => {
    const along = (a.t ? W : H) - GAP * (n - 1);       // size of the axis the tracks split
    const track = along * w[i];
    const across = ((a.t ? H : W) - GAP * (count - 1)) / count; // each cell on the other axis
    const cw = a.t ? track : across, ch = a.t ? across : track;
    const vw = Math.max(1, Math.min(cw, (ch - bar) * RATIO));
    for (let k = 0; k < count; k++) { logSum += Math.log(vw * (vw / RATIO)); cells++; }
  });
  return Math.exp(logSum / cells);
}

function bestAlpha(a, W, H, bar) {
  // One stream on top and two below: give the top row a bit more height (about 58%) so its
  // picture grows and its side bars shrink, without making the bottom two small.
  if (!a.t && a.rows.length === 2 && a.rows[0] === 1 && a.rows[1] === 2) return { alpha: 0.5, score: scoreFit(a, 0.5, W, H, bar) };
  return ALPHAS.map((alpha) => ({ alpha, score: scoreFit(a, alpha, W, H, bar) })).sort((x, y) => y.score - x.score)[0];
}

// The arrangement in use (the pick, or the best fit when set to Auto) and how to size its tracks.
function currentArrangement() {
  const list = arrangementsFor(streams.length);
  if (!list.length) return undefined;
  const { W, H } = stageSize();
  const bar = barHeight();
  const fit = (a) => ({ a, ...bestAlpha(a, W, H, bar) });
  const picked = list.find((a) => a.id === chosen);
  // Auto: best score wins; near-ties keep the earlier arrangement so stream 1 stays the big one.
  const best = picked ? fit(picked) : list.map(fit).reduce((top, cur) => (cur.score > top.score * 1.01 ? cur : top));
  return { ...best.a, weights: trackWeights(best.a, best.alpha), auto: !picked };
}

function renderPicker() {
  const box = $("#presets");
  box.replaceChildren();
  if (streams.length < 2) { $("#presets-wrap").hidden = true; return; }
  $("#presets-wrap").hidden = false;
  const cur = currentArrangement();
  const auto = el("button", "preset auto" + (cur.auto ? " on" : ""), "Auto");
  auto.type = "button";
  auto.title = "Auto: pick the arrangement that makes the pictures biggest for this window";
  auto.setAttribute("aria-pressed", String(cur.auto));
  auto.addEventListener("click", () => { chosen = null; render(); });
  box.append(auto);
  for (const a of arrangementsFor(streams.length)) {
    const b = el("button", "preset" + (!cur.auto && a.id === cur.id ? " on" : ""));
    b.type = "button";
    b.title = "Arrangement: " + a.rows.join(" + ") + (a.t ? " (sideways)" : "");
    b.setAttribute("aria-label", b.title);
    b.setAttribute("aria-pressed", String(!cur.auto && a.id === cur.id));
    const mini = el("span", "mini");
    mini.style.gridTemplateColumns = `repeat(${a.cols}, 1fr)`;
    mini.style.gridTemplateRows = `repeat(${a.rowsN}, 1fr)`;
    a.rects.forEach((x, i) => {
      const cell = el("i", "", String(i + 1));
      cell.style.gridArea = `${x.r} / ${x.c} / span ${x.rs} / span ${x.cs}`;
      mini.append(cell);
    });
    b.append(mini);
    b.addEventListener("click", () => { chosen = a.id; render(); });
    box.append(b);
  }
}

function makeTile(s) {
  const tile = el("section", "tile");
  tile.dataset.key = keyOf(s);
  const bar = el("div", "tile-bar");
  const handle = el("span", "handle", "⠿");
  handle.title = "Drag to reorder";
  handle.draggable = true;
  handle.addEventListener("dragstart", (e) => {
    e.dataTransfer.setData("text/plain", keyOf(s));
    e.dataTransfer.effectAllowed = "move";
    document.body.classList.add("dragging"); // lets drops reach tiles instead of the players
  });
  handle.addEventListener("dragend", () => document.body.classList.remove("dragging"));
  const badge = el("span", "badge " + s.p, PLATFORM[s.p]);
  const name = el("span", "tile-name", s.p === "yt" ? "Video " + s.id : s.p === "ytch" ? "Channel live" : s.id);
  const actions = el("span", "tile-actions");
  actions.append(
    btn("◀", "Move earlier", () => move(keyOf(s), -1)),
    btn("▶", "Move later", () => move(keyOf(s), 1)),
    btn("★", "Make main stream", () => makeMain(keyOf(s))),
    Object.assign(el("a", "icon", "↗"), { href: openUrl(s), target: "_blank", rel: "noopener noreferrer", title: "Open on " + PLATFORM[s.p] }),
    btn("✕", "Remove", () => remove(keyOf(s)))
  );
  bar.append(handle, badge, name, actions);
  const frame = el("div", "frame");
  const iframe = el("iframe");
  iframe.src = embedUrl(s);
  iframe.title = `${PLATFORM[s.p]} stream`;
  iframe.allow = "autoplay; fullscreen; picture-in-picture; encrypted-media";
  iframe.allowFullscreen = true;
  iframe.referrerPolicy = "strict-origin-when-cross-origin";
  iframe.loading = "lazy";
  frame.append(iframe);
  tile.append(bar, frame);
  tile.addEventListener("dragover", (e) => { if (document.body.classList.contains("dragging")) { e.preventDefault(); tile.classList.add("drop"); } });
  tile.addEventListener("dragleave", () => tile.classList.remove("drop"));
  tile.addEventListener("drop", (e) => {
    e.preventDefault();
    tile.classList.remove("drop");
    document.body.classList.remove("dragging");
    reorder(e.dataTransfer.getData("text/plain"), keyOf(s));
  });
  return tile;
}

function render() {
  const wrap = $("#streams");
  const keep = new Set(streams.map(keyOf));
  for (const [k, node] of tiles) if (!keep.has(k)) { node.remove(); tiles.delete(k); }
  const arr = streams.length ? currentArrangement() : null;
  if (arr) {
    const weighted = arr.weights.map((x) => `minmax(0, ${x.toFixed(4)}fr)`).join(" ");
    const even = (n) => `repeat(${n}, minmax(0, 1fr))`;
    wrap.style.gridTemplateColumns = arr.t ? weighted : even(arr.cols);
    wrap.style.gridTemplateRows = arr.t ? even(arr.rowsN) : weighted;
  } else {
    wrap.style.gridTemplateColumns = wrap.style.gridTemplateRows = "";
  }
  streams.forEach((s, i) => {
    const k = keyOf(s);
    let tile = tiles.get(k);
    if (!tile) { tile = makeTile(s); tiles.set(k, tile); wrap.append(tile); }
    // Slots are set with CSS grid placement, not by moving the element: moving an iframe in the
    // DOM would reload the player.
    const x = arr.rects[i];
    tile.style.gridArea = `${x.r} / ${x.c} / span ${x.rs} / span ${x.cs}`;
    tile.classList.toggle("main", i === 0);
  });
  const empty = $("#empty") ?? Object.assign(el("p", "ms-empty", "No streams yet. Click “+ Add” on the left and paste a Twitch, Kick or YouTube link."), { id: "empty" });
  if (!streams.length) wrap.append(empty); else empty.remove();
  wrap.classList.toggle("is-empty", !streams.length);
  renderPicker();
  save();
}

function save() {
  const data = { arrangement: chosen, streams };
  try { localStorage.setItem(STORE_KEY, JSON.stringify(data)); } catch { /* storage may be blocked */ }
  history.replaceState(null, "", streams.length ? "#" + encode() : location.pathname + location.search);
}

function encode() {
  return `a=${chosen ?? ""}&s=${streams.map((s) => `${s.p}:${s.id}`).join(",")}`;
}

function decode(hash) {
  const p = new URLSearchParams(hash.replace(/^#/, ""));
  const list = (p.get("s") ?? "").split(",").map((x) => {
    const i = x.indexOf(":");
    return { p: x.slice(0, i), id: x.slice(i + 1) };
  }).filter(valid);
  return { arrangement: p.get("a"), streams: list };
}

function load() {
  let data = null;
  if (location.hash.length > 1) data = decode(location.hash);
  if (!data?.streams.length) {
    try {
      const saved = JSON.parse(localStorage.getItem(STORE_KEY) ?? "null");
      if (saved) data = { arrangement: saved.arrangement, streams: (saved.streams ?? []).filter(valid) };
    } catch { /* ignore */ }
  }
  if (data) {
    streams = data.streams.slice(0, MAX_STREAMS);
    chosen = typeof data.arrangement === "string" && data.arrangement ? data.arrangement : null; // ignored unless valid for this count
  }
}

// Short messages shown over the streams for a few seconds.
let toastTimer;
function say(text, isError) {
  const t = $("#toast");
  t.textContent = text ?? "";
  t.classList.toggle("error", !!isError);
  t.classList.toggle("show", !!text);
  clearTimeout(toastTimer);
  if (text) toastTimer = setTimeout(() => t.classList.remove("show"), 5000);
}

// Returns { ok: true, note } or { ok: false, error }; the dialog displays the result.
function add(raw) {
  const r = parseInput(raw);
  if (r.error) return { ok: false, error: r.error };
  if (streams.some((s) => keyOf(s) === keyOf(r.stream))) return { ok: false, error: "That stream is already on the page." };
  if (streams.length >= MAX_STREAMS) return { ok: false, error: `Up to ${MAX_STREAMS} streams at once.` };
  streams.push(r.stream);
  render();
  const label = PLATFORM[r.stream.p] + " " + (r.stream.p === "yt" ? "video" : r.stream.p === "ytch" ? "channel" : r.stream.id);
  return { ok: true, note: `Added ${label}.` + (streams.length > 6 ? " Lots of players at once can slow your computer." : "") };
}

function remove(k) { streams = streams.filter((s) => keyOf(s) !== k); render(); }

function move(k, d) {
  const i = streams.findIndex((s) => keyOf(s) === k);
  const j = i + d;
  if (i < 0 || j < 0 || j >= streams.length) return;
  [streams[i], streams[j]] = [streams[j], streams[i]];
  render();
}

function makeMain(k) {
  const i = streams.findIndex((s) => keyOf(s) === k);
  if (i <= 0) return;
  streams.unshift(...streams.splice(i, 1));
  render();
}

function reorder(from, to) {
  if (from === to) return;
  const i = streams.findIndex((s) => keyOf(s) === from);
  const j = streams.findIndex((s) => keyOf(s) === to);
  if (i < 0 || j < 0) return;
  streams.splice(j, 0, ...streams.splice(i, 1));
  render();
}

const dialog = $("#add-dialog");
function setAddMsg(text, isError) {
  const m = $("#add-msg");
  m.textContent = text ?? "";
  m.classList.toggle("error", !!isError);
}
$("#open-add").addEventListener("click", () => {
  setAddMsg("");
  $("#add-input").value = "";
  if (dialog.showModal) dialog.showModal(); else dialog.setAttribute("open", "");
  $("#add-input").focus();
});
$("#add-done").addEventListener("click", () => dialog.close());
// Clicking the dimmed area outside the window closes it.
dialog.addEventListener("click", (e) => { if (e.target === dialog) dialog.close(); });
$("#add-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const input = $("#add-input");
  const r = add(input.value);
  if (r.ok) { input.value = ""; setAddMsg(r.note + " Paste another, or press Done."); }
  else setAddMsg(r.error, true);
  input.focus();
});
$("#fill").addEventListener("click", () => {
  const stage = $("#streams");
  if (document.fullscreenElement) document.exitFullscreen();
  else if (stage.requestFullscreen) stage.requestFullscreen().catch(() => say("Your browser blocked full screen.", true));
});
$("#clear").addEventListener("click", () => { streams = []; say(""); render(); });
$("#share").addEventListener("click", async () => {
  if (!streams.length) return say("Add a stream first.", true);
  const link = location.origin + location.pathname + "#" + encode();
  try { await navigator.clipboard.writeText(link); say("Link copied. Opening it restores these streams and this arrangement."); }
  catch { say("Copy this link: " + link); }
});

let resizeTimer;
const refit = () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => { if (streams.length) render(); }, 120); };
window.addEventListener("resize", refit);
document.addEventListener("fullscreenchange", refit);

load();
render();
