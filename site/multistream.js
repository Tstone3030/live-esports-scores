// Multi-stream viewer: Twitch, Kick and YouTube players side by side. No backend.
// Each stream is { p: "twitch" | "kick" | "yt" | "ytch", id: string }.

const MAX_STREAMS = 9;
const STORE_KEY = "multistream.v1";
const LAYOUTS = ["grid", "focus", "stack"];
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
let layout = "grid";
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
  wrap.className = "streams layout-" + layout;
  const keep = new Set(streams.map(keyOf));
  for (const [k, node] of tiles) if (!keep.has(k)) { node.remove(); tiles.delete(k); }
  streams.forEach((s, i) => {
    const k = keyOf(s);
    let tile = tiles.get(k);
    if (!tile) { tile = makeTile(s); tiles.set(k, tile); wrap.append(tile); }
    // CSS order, not DOM moves: moving an iframe in the DOM would reload the player.
    tile.style.order = String(i);
    tile.classList.toggle("main", i === 0);
    tile.style.gridRow = layout === "focus" && i === 0 ? `1 / span ${Math.max(1, streams.length - 1)}` : "";
  });
  const empty = $("#empty") ?? Object.assign(el("p", "ms-empty", "No streams yet. Paste a Twitch, Kick or YouTube link above."), { id: "empty" });
  if (!streams.length) wrap.append(empty); else empty.remove();
  document.querySelectorAll("#layouts button").forEach((b) => b.classList.toggle("on", b.dataset.layout === layout));
  save();
}

function save() {
  const data = { layout, streams };
  try { localStorage.setItem(STORE_KEY, JSON.stringify(data)); } catch { /* storage may be blocked */ }
  history.replaceState(null, "", streams.length ? "#" + encode() : location.pathname + location.search);
}

function encode() {
  return `l=${layout}&s=${streams.map((s) => `${s.p}:${s.id}`).join(",")}`;
}

function decode(hash) {
  const p = new URLSearchParams(hash.replace(/^#/, ""));
  const list = (p.get("s") ?? "").split(",").map((x) => {
    const i = x.indexOf(":");
    return { p: x.slice(0, i), id: x.slice(i + 1) };
  }).filter(valid);
  return { layout: p.get("l"), streams: list };
}

function load() {
  let data = null;
  if (location.hash.length > 1) data = decode(location.hash);
  if (!data?.streams.length) {
    try {
      const saved = JSON.parse(localStorage.getItem(STORE_KEY) ?? "null");
      if (saved) data = { layout: saved.layout, streams: (saved.streams ?? []).filter(valid) };
    } catch { /* ignore */ }
  }
  if (data) {
    streams = data.streams.slice(0, MAX_STREAMS);
    if (LAYOUTS.includes(data.layout)) layout = data.layout;
  }
}

function say(text, isError) {
  const m = $("#msg");
  m.textContent = text ?? "";
  m.classList.toggle("error", !!isError);
}

function add(raw) {
  const r = parseInput(raw);
  if (r.error) return say(r.error, true);
  if (streams.some((s) => keyOf(s) === keyOf(r.stream))) return say("That stream is already on the page.", true);
  if (streams.length >= MAX_STREAMS) return say(`Up to ${MAX_STREAMS} streams at once.`, true);
  streams.push(r.stream);
  say(streams.length > 6 ? "Lots of players at once can slow your computer." : "");
  render();
}

function remove(k) { streams = streams.filter((s) => keyOf(s) !== k); say(""); render(); }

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

$("#add-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const input = $("#add-input");
  add(input.value);
  if (!$("#msg").classList.contains("error")) input.value = "";
});
$("#layouts").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-layout]");
  if (b) { layout = b.dataset.layout; render(); }
});
$("#clear").addEventListener("click", () => { streams = []; say(""); render(); });
$("#share").addEventListener("click", async () => {
  if (!streams.length) return say("Add a stream first.", true);
  const link = location.origin + location.pathname + "#" + encode();
  try { await navigator.clipboard.writeText(link); say("Link copied. Opening it restores these streams and this layout."); }
  catch { say("Copy this link: " + link); }
});

load();
render();
