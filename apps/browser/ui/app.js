// browser's page: its tabs, each a web view (salir's "web" embed: a web page of its own,
// under this page, where #views is see-through) or one of the browser's own pages (a new
// tab, history, bookmarks, downloads, settings: #page). The web views tell what happens in
// them (salir/src/web.rs: where they are, their title, a download...) and are told what to
// do (go, back, find...). The keys the browser keeps (KEYS) come to it from a web view
// that has the keyboard as {key} messages, and as keydown here otherwise.
//
// Over a web view, the pointer is its; while something of the browser's is shown over it
// (a menu, the suggestions, a dialog), the browser's (pointer(): its {input: false}).
import { youtubeSyncExpression } from "./youtube.js";
import { askPassword, clipboardKey, closeWindow, copyText, fieldMenuItems, pasteText, ready, tooltips } from "../engine/ui/kit.js";
import { loadPage } from "./load.js";

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const params = new URLSearchParams(location.search);
const PRIVATE = params.get("private") === "1";
const WINDOW_ID = Math.random().toString(36).slice(2);
const q = PRIVATE ? "?private=1" : "";
// (A request that failed (the server unreachable, or slow to answer: 20 s), noted, and told to the
// server, which logs it, once one gets through again.)
const failed = [];
const api = async (path, opts = {}) => {
  const started = Date.now();
  let res;
  try {
    res = await fetch(path + (path.includes("?") ? q.replace("?", "&") : q), { ...opts, headers: { "content-type": "application/json" }, signal: opts.signal ?? AbortSignal.timeout(20_000) });
  } catch (err) {
    if (err.name !== "AbortError" && failed.length < 50) failed.push({ path: path.split("?")[0], at: new Date(started).toTimeString().slice(0, 8), after: Date.now() - started, error: err.name === "TimeoutError" ? "no answer in 20 s" : err.message });
    throw err;
  }
  if (failed.length && !path.startsWith("/api/client-log")) post("/api/client-log", { failed: failed.splice(0) }).catch(() => {});
  if (!res.ok) throw Object.assign(new Error((await res.text()) || res.statusText), { status: res.status }); // (401: sudo's password wanted)
  return res.json();
};
const post = (path, body, method = "POST") => api(path, { method, body: JSON.stringify(body) });

// The keys the browser keeps while a web page has the keyboard (salir matches them: Ctrl, Alt, Shift, Super; a letter in capitals).
const KEYS = [
  "Ctrl+T", "Ctrl+W", "Ctrl+F4", "Ctrl+Shift+T", "Ctrl+Tab", "Ctrl+Shift+Tab", "Ctrl+PageDown", "Ctrl+PageUp",
  ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => `Alt+${n}`),
  "Ctrl+L", "Alt+D", "F6", "Ctrl+K", "Alt+ArrowLeft", "Alt+ArrowRight", "Alt+Home", "F5", "Ctrl+R", "Ctrl+F5", "Ctrl+Shift+R",
  "Ctrl+F", "F3", "Shift+F3", "Ctrl+G", "Ctrl+Shift+G", "Ctrl+D", "Ctrl+Shift+B", "Ctrl+Shift+O", "Ctrl+H", "Ctrl+J",
  "Ctrl+=", "Ctrl++", "Ctrl+Shift++", "Ctrl+-", "Ctrl+0", "Ctrl+P", "Ctrl+S", "Ctrl+N", "Ctrl+Shift+N", "F11", "F12", "Ctrl+Shift+I", "Ctrl+U",
];
// The clipboard's keys, from a web page: done through the desktop's clipboard (kit.js), Chromium's own
// doesn't reach it here. (In the browser's own fields: as kit.js's clipboardKey has them.)
const CLIPBOARD_KEYS = {
  // (Ctrl+Super+…: Omarchy's Super+C, X, V, sent as Ctrl+C, X, V with Super still held.)
  "Ctrl+C": "copy", "Ctrl+Insert": "copy", "Super+C": "copy", "Ctrl+Super+C": "copy",
  "Ctrl+X": "cut", "Shift+Delete": "cut", "Super+X": "cut", "Ctrl+Super+X": "cut",
  "Ctrl+V": "paste", "Ctrl+Shift+V": "paste", "Shift+Insert": "paste", "Super+V": "paste", "Ctrl+Super+V": "paste",
};
const ZOOMS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5];
const level = (factor) => Math.log(factor) / Math.log(1.2); // (Chromium's zoom level: each step ×1.2)

const state = {
  tabs: [], here: null, closed: [], settings: {}, engines: {}, bookmarks: [], zoom: {}, adblock: null, unblocked: null, incognito: false,
  downloads: new Map(), // id -> its last message, and `ui`: what's been asked and not yet done ("canceling"...)
  starting: new Map(), // address -> {key, url, name, at}: a download asked for, not yet begun
  overlays: 0,
  nextTab: 1,
  ai: { model: "", context: "", open: false, options: {} }, // (its AI page's: kept with its tabs, keepSession)
};

// ---------------------------------------------------------------- addresses

const INTERNAL = { newtab: "", history: "browser:history", bookmarks: "browser:bookmarks", downloads: "browser:downloads", settings: "browser:settings", playlist: "browser:playlist", load: "browser:load", userscripts: "browser:userscripts", sessions: "browser:sessions", passwords: "browser:passwords", ai: "browser:ai" };
const internalOf = (url) => (url === "" ? "newtab" : Object.entries(INTERNAL).find(([, v]) => v && v === url)?.[0] ?? null);

/** What's typed, as an address (a search's if it isn't one). */
function addressFor(text) {
  const t = text.trim();
  if (!t) return null;
  if (internalOf(t)) return t;
  if (/^(https?|file|ftp|about|view-source|data|chrome):/i.test(t)) return t;
  if (/^\//.test(t)) return `file://${t}`;
  if (!/\s/.test(t)) {
    if (/^(localhost|(\d{1,3}\.){3}\d{1,3}|\[[0-9a-f:]+\])(:\d+)?(\/.*)?$/i.test(t)) return `http://${t}`;
    if (/^[\w-]+(\.[\w-]+)+(:\d+)?([/?#].*)?$/.test(t) && /\.[a-z]{2,}(:\d+)?([/?#]|$)/i.test(t)) return `https://${t}`;
  }
  return searchUrl(t);
}

function searchUrl(text) {
  const engine = state.engines[state.settings.search] ?? state.engines.duckduckgo ?? { url: "https://duckduckgo.com/?q=%s" };
  return engine.url.replace("%s", encodeURIComponent(text));
}

const hostOf = (url) => {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
};
const shown = (url) => (url && !internalOf(url) && !/^about:blank$/.test(url) ? url : "");

// A site's icon: its page's own (what the page says it is: any address), else its /favicon.ico. Fetched by
// this page, the browser's own: with no referrer (it's this page's address, its server's port: not the
// site's to know), and never from this server itself (an icon named as one of phil's own addresses was
// asked for with this page's session: any GET of any app's, at a web page's word).
function favicon(url, icon, cls = "favicon") {
  const host = hostOf(url);
  let src = null;
  try {
    const u = new URL(icon || `${new URL(url).origin}/favicon.ico`);
    if (/^(https?|data|blob):$/.test(u.protocol) && (u.protocol === "data:" || u.protocol === "blob:" || u.host !== location.host)) src = u.href;
  } catch { /* not an address */ }
  // (A private window's: none fetched here, by this page: asked for outside its profile, kept in
  // this page's cache on disk. Its tabs' own come read in their pages: privateIcon.)
  if (src && (PRIVATE || state.incognito) && !src.startsWith("data:")) src = null;
  if (src && (icon || /^https?:/.test(url))) {
    const img = document.createElement("img");
    img.className = cls;
    img.alt = "";
    img.referrerPolicy = "no-referrer";
    img.src = src;
    img.onerror = () => img.replaceWith(letter(host));
    return img;
  }
  return letter(host);
}

function letter(host) {
  const el = document.createElement("span");
  el.className = "letter";
  el.textContent = (host.replace(/^www\./, "")[0] || "·");
  return el;
}

const icon = (name) => `<svg><use href="#i-${name}"/></svg>`;
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

// ---------------------------------------------------------------- tabs

const tabsEl = $("#tabs"), views = $("#views"), mainPage = $("#page");
// The internal page shown: #page, or a playlist tab's own (kept while other tabs are shown, its
// player as it was left: not loaded again).
let page = mainPage;

/** A new tab: at `url` (none: a new tab's page), or a page a web view opened (`adopt`: its "popup" id). */
// (`lazy`: a web page's, its view not made till it's shown (wake): a session's tabs opened again,
// all loading at once otherwise.)
function newTab(url = "", { background = false, adopt = null, after = null, lazy = false } = {}) {
  const pending = lazy && adopt === null && !!url && !internalOf(url);
  // (A page to load: loading from the start, its spinner shown at once.)
  const tab = { id: state.nextTab++, url: url || "", title: "", icon: null, pending, loading: adopt !== null || (!!url && !internalOf(url) && !pending), back: false, forward: false, progress: 0, view: null, box: null, zoom: 0, opener: after?.id ?? null, found: null, focusedWeb: false };
  const i = after ? state.tabs.indexOf(after) + 1 + state.tabs.filter((t) => t.opener === after.id).length : state.tabs.length;
  state.tabs.splice(i, 0, tab);
  tab.el = tabElement(tab);
  if (adopt !== null || (url && !internalOf(url) && !pending)) makeView(tab, adopt !== null ? { adopt } : { url });
  renderTabs();
  if (!background || (!state.here && !pending)) select(tab);
  return tab;
}

// A tab opened without its view (newTab's lazy): its view made, its page loading.
function wake(tab) {
  if (!tab.pending) return;
  tab.pending = false;
  tab.loading = true;
  makeView(tab, { url: tab.url });
  updateTabElement(tab);
}

function makeView(tab, how) {
  tab.box = document.createElement("div");
  tab.box.className = "view";
  tab.box.hidden = true;
  views.append(tab.box);
  tab.view = salir.embed(tab.box, "web", viewOptions(how));
  tab.view.on((m) => onView(tab, m));
  if (tab === state.here) show(tab);
}

// A web view's options: `how` (its url, or adopt), and the window's (keys, profile, ad blocking...).
function viewOptions(how) {
  return {
    ...how, keys: [...KEYS, ...Object.keys(CLIPBOARD_KEYS)], profile: PRIVATE || state.incognito ? `private-${WINDOW_ID}` : "default",
    // (Ads blocked as Brave and uBlock do: the lists' network rules, scriptlets, elements hidden: adblock.js.)
    ...(state.settings.blockAds && state.adblock ? { filters: state.adblock.filters, cosmetic: state.adblock.cosmetic } : {}),
    handOff: true, // (its downloads, and magnet: links, phil's: handOff() below)
    ...(state.unblocked ? { unblocked: state.unblocked.file } : {}), // (sites left as they are: the shield, unblock())
    ...(state.userscripts ? { userscripts: state.userscripts } : {}), // (the userscripts switched on: their file, userscripts.js)
    notifications: state.notifications, // (the sites' notifications allowed or blocked: askNotifications() below)
  };
}

// What the internal page shown is doing that's to stop when another's shown (its player, its
// connections): set by the page.
let leavePage = null;

function select(tab, { focusPage = true } = {}) {
  if (!tab) return;
  const was = state.here;
  if (was && was !== tab && was.box) was.box.hidden = true;
  wake(tab);
  state.here = tab;
  if (!isButtonTab(tab)) state.lastStrip = tab;
  // (One of the browser's pages left that has no button of its own always: closed, its button gone.)
  // (Not the AI's while it's answering: its answer went on unseen, not to be stopped, and was lost
  // to the page opened again.)
  if (was && was !== tab && isButtonTab(was) && !pinned(internalOf(was.url))) close(was);
  closePopovers();
  if (document.activeElement === address || document.activeElement === find) document.activeElement.blur();
  for (const t of state.tabs) t.el.classList.toggle("here", t === tab);
  tab.el.scrollIntoView({ block: "nearest", inline: "nearest" });
  show(tab);
  updateToolbar();
  closeFind();
  if (focusPage) {
    if (tab.view) keyboardToView(tab);
    else focusAddressOrSearch(tab);
  }
}

function show(tab) {
  if (tab !== state.here) return;
  const internal = !tab.view;
  if (tab.box) tab.box.hidden = internal;
  leavePage?.(); // (what the page shown was doing, stopped: its connections)
  leavePage = null;
  // (A page of its own (the playlist's, the AI's: kept as it's left, its player, its answer
  // coming); one gone, or its tab gone elsewhere, dropped.)
  for (const t of state.tabs) if (t.page && !OWN_PAGES.has(internalOf(t.url))) t.page.remove(), (t.page = null);
  page = internal && OWN_PAGES.has(internalOf(tab.url)) ? playlistSection(tab) : mainPage;
  const kept = new Set(state.tabs.map((t) => t.page).filter(Boolean));
  for (const el of $$(".page-own")) if (!kept.has(el)) el.remove();
  for (const el of [mainPage, ...kept]) el.hidden = !internal || el !== page;
  if (internal) renderPage(tab);
  if (barMode() === "newtab") renderBar();
  document.title = tab.title || (internal ? pageTitle(tab) : shown(tab.url)) || "New tab";
  renderTabs(); // (a tab become one of the browser's pages, or one of those a web page's: its place)
}

// (`moved`: gone to another window: not one closed, to open again here too.)
function close(tab, { moved = false } = {}) {
  tab.aiStop?.(); // (the AI page's answer coming: stopped, what's come kept)
  const i = state.tabs.indexOf(tab);
  if (i < 0) return;
  if (tab.url && !internalOf(tab.url) && !moved) state.closed.push({ url: tab.url, index: i });
  state.tabs.splice(i, 1);
  tab.el.remove();
  tab.view?.remove();
  tab.box?.remove();
  if (!state.tabs.length) {
    // The last one: the window with it (a private window's cookies with it).
    return void (globalThis.salir ? salir.close() : globalThis.close());
  }
  if (state.here === tab) {
    // (One of the browser's pages: back to the tab shown before it. A tab of the strip: its opener,
    // or the one beside it; none left, a page's.)
    const strip = stripTabs();
    const opener = state.tabs.find((t) => t.id === tab.opener);
    const back = isButtonTab(tab) && state.tabs.includes(state.lastStrip) ? state.lastStrip : null;
    select(back ?? opener ?? strip[Math.min(i, strip.length - 1)] ?? state.tabs.at(-1));
  }
  renderTabs();
}

function reopen() {
  const last = state.closed.pop();
  if (!last) return;
  const tab = newTab(last.url);
  state.tabs.splice(state.tabs.indexOf(tab), 1);
  state.tabs.splice(Math.min(last.index, state.tabs.length), 0, tab);
  renderTabs();
}

function tabElement(tab) {
  const el = document.createElement("div");
  el.className = "tab";
  el.setAttribute("role", "tab");
  el.innerHTML = `<span class="ic"></span><span class="title"></span><button class="close" title="Close tab (Ctrl+W)">${icon("x")}</button>`;
  el.addEventListener("pointerdown", (e) => {
    if (e.button === 1) return e.preventDefault(); // (the middle button: closed on its release)
    if (e.target.closest(".close") || e.button !== 0) return;
    select(tab);
    dragTab(tab, e);
  });
  el.addEventListener("auxclick", (e) => e.button === 1 && close(tab));
  // (The wheel over it: its volume, up or down 5%.)
  el.addEventListener("wheel", (e) => {
    if (!sounds(tab) || !e.deltaY) return;
    e.preventDefault();
    setTabVolume(tab, Math.max(0, Math.min(100, Math.round(((tab.volume ?? 100) + (e.deltaY < 0 ? 5 : -5)) / 5) * 5)));
  }, { passive: false });
  el.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    openMenu(e.clientX, e.clientY, [
      { label: "New tab", key: "Ctrl+T", run: () => newTab("", { after: tab }) },
      { label: "Reload", run: () => reloadTab(tab), disabled: !tab.view && !internalOf(tab.url) },
      { label: "Duplicate", run: () => select(newTab(tab.url, { after: tab })), disabled: !tab.view && !internalOf(tab.url) },
      { label: tab.muted ? "Unmute" : "Mute", run: () => muteTab(tab, !tab.muted), disabled: !sounds(tab) },
      { element: volumeSlider(tab) },
      { label: tab.showLoad ? "Show its title" : "View load", run: () => showTabLoad(tab, !tab.showLoad), disabled: !tab.view },
      null,
      { label: "Close tab", key: "Ctrl+W", run: () => close(tab) },
      { label: "Close other tabs", run: () => stripTabs().filter((t) => t !== tab).forEach(close), disabled: stripTabs().length < 2 },
      { label: "Close tabs to the right", run: () => stripTabs().slice(stripTabs().indexOf(tab) + 1).forEach(close) },
      { label: "Reopen closed tab", key: "Ctrl+Shift+T", run: reopen, disabled: !state.closed.length },
    ]);
  });
  $(".close", el).addEventListener("click", (e) => (e.stopPropagation(), close(tab)));
  updateTabElement(tab, el);
  return el;
}

// ---------------------------------------------------------------- a tab's sound

// Whether a tab can play sound: a web page's.
const sounds = (tab) => !!tab.view;

// Muted or not (the tab's mark shows it): a web view's (salir: Chromium's sound and mpv's video's).
function muteTab(tab, muted) {
  tab.muted = muted;
  tab.view?.send({ mute: muted });
  updateTabElement(tab);
}

// Its volume (0..100), the same ways.
function setTabVolume(tab, volume) {
  tab.volume = volume;
  tab.view?.send({ volume: volume / 100 });
  updateTabElement(tab);
}

// The tab menu's volume: a slider, the tab's sound as it's moved (the menu left open).
function volumeSlider(tab) {
  const row = document.createElement("label");
  row.className = "menu-volume";
  row.innerHTML = `${icon("volume-2")}<input type="range" min="0" max="100" step="1"><span class="v"></span>`;
  const input = $("input", row), v = $(".v", row);
  input.value = String(tab.volume ?? 100);
  input.disabled = !sounds(tab);
  v.textContent = `${input.value}%`;
  input.addEventListener("input", () => {
    v.textContent = `${input.value}%`;
    setTabVolume(tab, Number(input.value));
  });
  return row;
}

// ---------------------------------------------------------------- a tab's load

// A tab's load in place of its title (its menu's View load): its page's process's CPU and memory
// (a renderer's: salir tells which, {"process": {pid}}; shared with its site's other tabs), and
// the GPU process's (all the browser's pages': their pictures are drawn there). Every 2 s while one's shown.
let loadTimer = 0;
function showTabLoad(tab, on) {
  tab.showLoad = on;
  updateTabElement(tab);
  if (on && !loadTimer) {
    tabLoads();
    loadTimer = setInterval(tabLoads, 2000);
  }
}
async function tabLoads() {
  const showing = state.tabs.filter((t) => t.showLoad);
  if (!showing.length) return void (clearInterval(loadTimer), (loadTimer = 0));
  if (document.hidden) return; // (the window not shown: nobody's reading it)
  const s = await api("/api/load").catch(() => null);
  if (!s) return;
  const byPid = new Map(s.procs.map((p) => [p.pid, p]));
  const mb = (n) => (n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GB` : `${Math.round(n / 1024 ** 2)} MB`);
  for (const tab of showing) {
    const p = byPid.get(tab.pid);
    if (!p) {
      tab.loadText = "load: not known yet";
      tab.loadTip = "Its page's process isn't known yet (it's told as its page loads).";
    } else {
      // (Its salir: up its parents; the GPU process among what that one started.)
      let top = p;
      while (byPid.get(top.ppid) && byPid.get(top.ppid).name === p.name) top = byPid.get(top.ppid);
      const under = (q) => { for (let r = q; r; r = byPid.get(r.ppid)) if (r.pid === top.pid) return true; return false; };
      const gpu = s.procs.find((q) => q.note?.title === "GPU process" && under(q));
      const sharing = state.tabs.filter((t) => t !== tab && t.view && t.pid === p.pid).length;
      tab.loadText = `${p.cpu.toFixed(0)}% CPU · ${mb(p.rss).replace(/ ([MG])B$/, "$1")} · GPU ${gpu?.gpu ?? 0}%`; // (short: a tab's room)
      tab.loadTip = `Its page's process (pid ${p.pid}${sharing ? `, shared with ${sharing} other tab${sharing === 1 ? "" : "s"} of its site` : ""}): ${p.cpu.toFixed(1)}% CPU (100%: a whole core), ${mb(p.rss)} memory.`
        + `\nGPU: the browser's GPU process, drawing all its tabs: ${gpu?.gpu ?? 0}% of the GPU${gpu?.gpuMem ? `, ${mb(gpu.gpuMem)} of its memory` : ""} (no tab's alone: Chromium draws them all in one).`;
    }
    updateTabElement(tab);
  }
}

// Cookies given (`browser --brave-cookies SITE`: Brave's, launch.js) into this browser's own: by
// a web view (DevTools' Network.setCookies: the browser's cookies, every tab's), one made for it,
// blank, if no tab has one (closed again once it's done).
function takeCookies(cookies) {
  let tab = state.tabs.find((t) => t.view);
  const made = !tab;
  if (made) tab = newTab("about:blank", { background: true });
  setTimeout(() => {
    tab.view?.send({ cdp: { method: "Network.setCookies", params: { cookies } } });
    if (made) setTimeout(() => close(tab), 1000);
  }, made ? 1500 : 0);
}

// Loaded again: a web page, or an internal page drawn again (the playlist's player as it is).
// Whether `url` matches a userscript's pattern: "*" anything (none too), the rest as it is
// (salir's userscripts.rs, which runs them).
function matchesPattern(pattern, url) {
  const re = new RegExp(`^${pattern.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
  return re.test(url ?? "");
}

function reloadTab(tab) {
  if (tab.view) tab.view.send({ reload: false });
  else if (tab === state.here) renderPage(tab);
}

// A tab dragged along the strip: a copy of it floating under the pointer, its place an empty slot
// the others slide around; let go, it settles there.
function dragTab(tab, e) {
  const startX = e.clientX, startY = e.clientY;
  let ghost = null, grabX = 0, top = 0, away = false, out = false, over = false, asked = 0, floated = false;
  // (Out of the window, the tab a small window of its own following the pointer (server.js:
  // tab-float, Hyprland's); back in, the one drawn here again.)
  const float = (on) => {
    if (on === floated) return;
    floated = on;
    ghost.style.visibility = on ? "hidden" : "";
    post("/api/tab-float", on ? { title: tab.title || shown(tab.url) || "New tab", icon: (tab.icon ?? "").length < 4000 ? tab.icon ?? "" : "", grab: [Math.round(grabX), 15], label: ghost.dataset.label ?? "New window" } : { end: true }).catch(() => {});
  };
  const begin = () => {
    const r = tab.el.getBoundingClientRect();
    grabX = startX - r.left;
    top = r.top;
    ghost = tab.el.cloneNode(true);
    ghost.classList.add("tab-ghost");
    ghost.classList.remove("dragging");
    Object.assign(ghost.style, { width: `${r.width}px`, height: `${r.height}px`, top: `${r.top}px`, left: `${r.left}px` });
    document.body.append(ghost);
    tab.el.classList.add("dragging");
    overlay(true); // (the web views not to take the pointer: a tab dragged over the page, or out)
    try {
      tab.el.setPointerCapture(e.pointerId); // (its moves, out of the window too)
    } catch { /* not a real pointer's */ }
  };
  const move = (ev) => {
    if (!ghost && Math.hypot(ev.clientX - startX, ev.clientY - startY) < 6) return; // (any way: down, out of the strip, too)
    if (!ghost) begin();
    // (Away from the strip (below it, or out of the window): a window of its own, once let go,
    // as Brave's tabs; the tab floating where the pointer is, saying so. Not the last tab's.)
    // Out of the window: another browser window's strip under the pointer (Hyprland's; asked
    // every 100 ms, that window marking the place), else a window of its own; the tab held at
    // this window's edge (it can't be drawn past it), saying which.
    const strip = tabsEl.getBoundingClientRect();
    out = ev.clientY < 0 || ev.clientX < 0 || ev.clientX >= innerWidth || ev.clientY >= innerHeight;
    if (out && performance.now() - asked > 100) {
      asked = performance.now();
      post("/api/tab-over", { id: WINDOW_ID }).then((r) => {
        const was = over;
        over = out && !!r?.target;
        if (ghost) ghost.dataset.label = over ? "Move to that window" : "New window";
        if (floated && was !== over) post("/api/tab-float", { label: ghost?.dataset.label }).catch(() => {});
      }).catch(() => {});
    }
    if (!out && over) (over = false), post("/api/tab-over", { id: WINDOW_ID, end: true }).catch(() => {});
    float(out); // (a window's only tab too: it may go to another window)
    away = (stripTabs().length > 1 && ev.clientY > strip.bottom + 40) || out;
    ghost.classList.toggle("away", away);
    if (away) {
      ghost.dataset.label ??= "New window";
      if (!out) ghost.dataset.label = "New window";
      ghost.style.left = `${Math.max(0, Math.min(ev.clientX - grabX, innerWidth - ghost.offsetWidth))}px`;
      ghost.style.top = `${Math.max(0, Math.min(ev.clientY - 14, innerHeight - ghost.offsetHeight - 26))}px`;
      return;
    }
    // (Along the strip; up and down a little, as if lifted.)
    const left = Math.max(strip.left - 8, Math.min(ev.clientX - grabX, strip.right - ghost.offsetWidth + 8));
    ghost.style.left = `${left}px`;
    ghost.style.top = `${top + Math.max(-4, Math.min(4, (ev.clientY - startY) / 4))}px`;
    // (Its place: where the pointer is among the others' middles, as laid out without it: not
    // as drawn, sliding to their places still, which moved it back and forth.)
    const order = stripTabs(), others = order.filter((t) => t !== tab);
    const from = order.indexOf(tab), room = tab.el.offsetWidth + (parseFloat(getComputedStyle(tabsEl).columnGap) || 0); // (its width and the gap)
    const px = ev.clientX - tabsEl.getBoundingClientRect().left + tabsEl.scrollLeft;
    let to = 0;
    others.forEach((t, i) => {
      if (px > t.el.offsetLeft + t.el.offsetWidth / 2 - (order.indexOf(t) > from ? room : 0)) to = i + 1;
    });
    if (to === from) return;
    // (The others slide to their new places: where each was, then eased to where it is.)
    const before = new Map(order.map((t) => [t, t.el.offsetLeft]));
    state.tabs.splice(state.tabs.indexOf(tab), 1);
    const next = others[to];
    state.tabs.splice(next ? state.tabs.indexOf(next) : state.tabs.indexOf(others.at(-1)) + 1, 0, tab);
    renderTabs();
    for (const t of others) {
      const dx = before.get(t) - t.el.offsetLeft;
      if (dx) t.el.animate([{ transform: `translateX(${dx}px)` }, { transform: "none" }], { duration: 150, easing: "ease-out" });
    }
  };
  // (Its page, live, to the new window (releaseTab); not moved: back in its tab here.)
  const toOwnWindow = (moved) => post("/api/window", { url: tab.url, private: PRIVATE, ...(moved ? { adopt: moved } : {}) }).then(() => close(tab, { moved: true }))
    .catch((err) => (retake(tab, moved), notice(`It couldn't be moved to a window of its own: ${err.message}`)));
  // (The drag taken away (the pointer's capture lost): as if let go where it began; its ghost, the
  // pages' pointer and the floating tab weren't given back.)
  const cancel = () => {
    removeEventListener("pointermove", move);
    removeEventListener("pointerup", up);
    removeEventListener("pointercancel", cancel);
    if (!ghost) return;
    overlay(false);
    if (floated) float(false);
    if (over) post("/api/tab-over", { id: WINDOW_ID, end: true }).catch(() => {});
    ghost.remove();
    tab.el.classList.remove("dragging");
  };
  const up = () => {
    removeEventListener("pointermove", move);
    removeEventListener("pointerup", up);
    removeEventListener("pointercancel", cancel);
    if (!ghost) return;
    overlay(false);
    if (floated) float(false);
    if (out) {
      // (Let go over another window: its page opened there, where it was let go; this tab gone,
      // and this window with it if it was its last. Elsewhere: a window of its own, as below.)
      ghost.remove();
      tab.el.classList.remove("dragging");
      const last = stripTabs().length === 1;
      releaseTab(tab).then((moved) => post("/api/tab-over", { id: WINDOW_ID, drop: moved ?? { url: tab.url } }).then((r) => {
        if (r?.moved) return last ? closeWindow() : close(tab, { moved: true });
        if (!last) return toOwnWindow(moved);
        retake(tab, moved);
      }).catch((err) => (retake(tab, moved), notice(`It couldn't be moved: ${err.message}`))));
      return;
    }
    if (away) {
      // (Its page in a new window, this tab gone.)
      ghost.remove();
      tab.el.classList.remove("dragging");
      return void releaseTab(tab).then(toOwnWindow);
    }
    const r = tab.el.getBoundingClientRect(), g = ghost;
    g.animate([{ left: g.style.left, top: g.style.top }, { left: `${r.left}px`, top: `${r.top}px` }], { duration: 120, easing: "ease-out" }).finished
      .catch(() => {}).finally(() => (g.remove(), tab.el.classList.remove("dragging")));
  };
  addEventListener("pointermove", move);
  addEventListener("pointerup", up);
  addEventListener("pointercancel", cancel);
}

// A tab's page let go of by its view, live (salir's "release": the view gone from this window, its
// page kept for another window's view to adopt: not loaded again, its scroll, what's typed in it,
// its video playing, its history kept): what the tab there's made with (adoptTab): the page's
// number, what this tab showed. Null if it can't be (one of the browser's pages; salir didn't): its
// address opened there instead.
function releaseTab(tab) {
  if (!tab.view) return Promise.resolve(null);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), 1000);
    tab.onReleased = (n) => (clearTimeout(timer), resolve(n ?? null));
    tab.view.send({ release: true });
  }).then((n) => {
    tab.onReleased = null;
    if (n == null) return null;
    return { adopt: n, url: tab.url, title: tab.title, icon: tab.icon, back: tab.back, forward: tab.forward, zoom: tab.zoom, muted: !!tab.muted, volume: tab.volume ?? 100, audible: [...(tab.audible ?? [])] };
  });
}

// A tab whose page was let go of (releaseTab), not moved after all: its page back in it.
function retake(tab, moved) {
  if (!moved || !state.tabs.includes(tab)) return;
  tab.view?.remove();
  tab.box?.remove();
  makeView(tab, { adopt: moved.adopt });
}

// A tab another window let go of (releaseTab): its page, live, in a new tab here, as it was shown.
function adoptTab(moved, opts = {}) {
  const tab = newTab(String(moved.url ?? ""), { ...opts, adopt: Number(moved.adopt) });
  Object.assign(tab, { title: String(moved.title ?? ""), icon: moved.icon ?? null, back: !!moved.back, forward: !!moved.forward, zoom: Number(moved.zoom) || 0,
    muted: !!moved.muted, volume: Number(moved.volume) || 100, audible: new Set(moved.audible ?? []), loading: false, adopting: !!tab.url });
  updateTabElement(tab);
  if (tab === state.here) updateToolbar();
  return tab;
}

// Where in the strip window-x `x` (CSS pixels) is: the strip tabs' index it'd go before.
function stripAt(x) {
  const strip = stripTabs();
  const i = strip.findIndex((t) => {
    const r = t.el.getBoundingClientRect();
    return x < r.left + r.width / 2;
  });
  return i < 0 ? strip.length : i;
}

// A tab dragged over this window from another: a mark where it'd go (x: window-x), or none.
function dropMark(x) {
  let mark = $(".tab-drop-mark");
  if (x === null) return void mark?.remove();
  if (!mark) (mark = document.createElement("div")), (mark.className = "tab-drop-mark"), document.body.append(mark);
  const strip = stripTabs(), at = stripAt(x), r = tabsEl.getBoundingClientRect();
  const edge = strip[at] ? strip[at].el.getBoundingClientRect().left - 2 : strip.length ? strip.at(-1).el.getBoundingClientRect().right + 1 : r.left;
  Object.assign(mark.style, { left: `${edge}px`, top: `${r.top + 4}px`, height: `${r.height - 8}px` });
}

function renderTabs() {
  // (In order; the elements kept, only moved. The browser's own pages: buttons, not in the strip.)
  const strip = stripTabs();
  for (const t of state.tabs) if (isButtonTab(t) && t.el.parentNode) t.el.remove();
  strip.forEach((t, i) => {
    if (tabsEl.children[i] !== t.el) tabsEl.insertBefore(t.el, tabsEl.children[i] ?? null);
  });
  renderPageButtons();
  // (Crowded, a tab's width each: under 110 px, the close button the shown tab's only, its room
  // the title's; under 56, no title, its icon alone.)
  // (The room they could have: the strip's and the free room after it (the spacer's), not the
  // strip's alone, which is as wide as its tabs: narrow once (a window opening tiny), they stayed so.)
  const room = tabsEl.clientWidth + ($("#toolbar .spacer")?.offsetWidth ?? 0);
  const each = room / Math.max(1, strip.length);
  for (const t of strip) {
    t.el.classList.toggle("compact", each < 110);
    t.el.classList.toggle("narrow", each < 56);
  }
}

// ---------------------------------------------------------------- the browser's pages: buttons

// The browser's own pages (all but a new tab's) aren't in the tab strip: each is a button in the
// toolbar, lit while it's shown, as a tab would be. A pinned one's always there (its page kept
// when another tab's shown: the playlist's player as it's left; Settings' pinnedPages, the
// playlist's and Downloads' at first); the others' only while open: closed when another tab's
// shown. Any pinned or unpinned from its button's menu.
const PAGES = ["history", "bookmarks", "passwords", "settings", "userscripts", "sessions", "load", "ai", "playlist", "downloads"]; // (the buttons' order)
const PAGE_ICONS = { ai: "bot", history: "clock", bookmarks: "bookmark", passwords: "key-round", settings: "settings", userscripts: "code", sessions: "lock", load: "activity", playlist: "list-video", downloads: "download" };
const pinned = (name) => (state.settings.pinnedPages ?? ["playlist", "downloads"]).includes(name);
function pin(name, on) {
  const now = (state.settings.pinnedPages ?? ["playlist", "downloads"]).filter((n) => n !== name);
  state.settings.pinnedPages = on ? [...PAGES, ...TOOLS].filter((n) => n === name || now.includes(n)) : now;
  put("/api/settings", { pinnedPages: state.settings.pinnedPages }).catch(() => {});
  renderPageButtons();
}
const isButtonTab = (t) => !!t && !t.view && !!internalOf(t.url) && internalOf(t.url) !== "newtab";
const stripTabs = () => state.tabs.filter((t) => !isButtonTab(t));
const pageTab = (name) => state.tabs.find((t) => !t.view && t.url === INTERNAL[name]);

// The buttons as the pages are: a pinned one's, or an open one's (each made once, kept, hidden
// when neither); the one shown lit. (Downloads': its own, its progress ring in it.)
function renderPageButtons() {
  const box = $("#page-buttons");
  for (const name of PAGES) {
    let b = $(`[data-page="${name}"]`, box);
    if (!b) {
      b = Object.assign(document.createElement("button"), { className: "icon page-btn" });
      b.dataset.page = name;
      b.innerHTML = icon(PAGE_ICONS[name]);
      box.insertBefore(b, $('[data-page="downloads"]', box));
    }
    if (!b.dataset.bound) (b.dataset.bound = "1"), pageButton(b);
    // (Downloads' while one's under way too: its ring.)
    b.hidden = !(pinned(name) || pageTab(name) || (name === "downloads" && b.classList.contains("active"))) || (name === "playlist" && !keepsPlaylist());
    if (name !== "downloads") b.title = `${pageTitle({ url: INTERNAL[name] })}${name === "downloads" ? " (Ctrl+J)" : ""} · right-click: ${pinned(name) ? "unpin" : "pin"}, its menu`;
  }
  const shown = isButtonTab(state.here) ? internalOf(state.here.url) : null;
  for (const b of $$(".page-btn")) b.classList.toggle("here", b.dataset.page === shown);

  renderVideosButton();
}

// A page's button: a click shows it (shown: back to the tab before it), a middle click closes it,
// its menu (the playlist's sound, too).
function pageButton(b) {
  const name = b.dataset.page;
  b.addEventListener("click", () => {
    const t = pageTab(name);
    if (t && t === state.here) return select(state.tabs.includes(state.lastStrip) ? state.lastStrip : stripTabs().at(-1) ?? t);
    openInternal(name);
  });
  b.addEventListener("auxclick", (e) => e.button === 1 && pageTab(name) && close(pageTab(name)));
  b.addEventListener("mousedown", (e) => e.button === 1 && e.preventDefault());
  b.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    const t = pageTab(name);
    openMenu(e.clientX, e.clientY, [
      { label: t ? "Reload" : "Open", run: () => (t ? (select(t), reloadTab(t)) : openInternal(name)) },

      null,
      { label: pinned(name) ? "Unpin from the toolbar" : "Pin to the toolbar", run: () => pin(name, !pinned(name)) },
      null,
      { label: "Close", key: t === state.here ? "Ctrl+W" : "", run: () => t && close(t), disabled: !t },
    ]);
  });
}

function updateTabElement(tab, el = tab.el) {
  const ic = $(".ic", el);
  const own = { newtab: "plus", ...PAGE_ICONS }[internalOf(tab.url)] ?? "globe";
  // (Made again only when it's another: each title, sound and load message came here, a new <img> each time, its spinner begun again.)
  const web = tab.view || tab.pending; // (a web page's, its view there or to come)
  const key = tab.loading ? "loading" : web ? `icon ${tab.icon || hostOf(tab.url)}` : `own ${own}`;
  if (ic.dataset.key !== key) {
    ic.dataset.key = key;
    ic.replaceChildren(tab.loading ? Object.assign(document.createElement("span"), { className: "spinner" }) : web ? favicon(tab.url, tab.icon) : document.createRange().createContextualFragment(icon(own)));
  }
  const title = tab.title || (web ? shown(tab.url) : pageTitle(tab)) || "New tab";
  // (Its load instead, while it's asked for: View load.)
  $(".title", el).textContent = tab.showLoad ? tab.loadText ?? "…" : title;
  el.classList.toggle("showing-load", !!tab.showLoad);
  el.title = tab.showLoad ? `${title}\n${tab.loadTip ?? "Its load: asked for…"}` : title;
  // (Its sound turned off or down: marked, a click on the mark turning it on again. Making a
  // sound: a speaker, a click muting it, as Brave's.)
  // (Its room kept whether it's shown or not: the tab's width the same as the volume changes.)
  const quiet = tab.muted || (tab.volume ?? 100) < 100;
  const audible = !!tab.audible?.size;
  let mark = $(".audio", el);
  if (!mark) {
    mark = Object.assign(document.createElement("button"), { className: "audio" });
    mark.addEventListener("click", (e) => (e.stopPropagation(), tab.muted ? muteTab(tab, false) : (tab.volume ?? 100) < 100 ? setTabVolume(tab, 100) : tab.audible?.size && muteTab(tab, true)));
    mark.addEventListener("pointerdown", (e) => e.stopPropagation());
    $(".title", el).after(mark);
  }
  if (isButtonTab(tab)) renderPageButtons();
  mark.classList.toggle("on", quiet || audible);
  mark.classList.toggle("playing", audible && !tab.muted);
  const markIcon = quiet ? (tab.muted ? "volume-x" : "volume-1") : audible ? "volume-2" : "";
  if (mark.dataset.icon !== markIcon) (mark.innerHTML = markIcon ? icon(markIcon) : ""), (mark.dataset.icon = markIcon);
  mark.title = quiet ? (tab.muted ? "Muted: click to unmute" : `Volume ${tab.volume}%: click for full volume (the wheel over the tab: up, down)`) : audible ? "Playing sound: click to mute" : "";
}

const pageTitle = (tab) => ({ history: "History", bookmarks: "Bookmarks", downloads: "Downloads", settings: "Settings", playlist: "Playlist", load: "System load", userscripts: "Userscripts", sessions: "Sessions", passwords: "Passwords", ai: "AI" })[internalOf(tab.url)] ?? "New tab";

// ---------------------------------------------------------------- what the web views tell

function onView(tab, m) {
  if (m.cdp) return void cdpAnswered(m.cdp); // (a DevTools call's answer: cdp())
  if (m.audible) {
    // (Making a sound, its frames' any: its tab's speaker, as Brave's.)
    tab.audible ??= new Set();
    if (m.audible.on) tab.audible.add(m.audible.frame);
    else tab.audible.delete(m.audible.frame);
    return void updateTabElement(tab);
  }
  if (m.media && typeof m.media === "object") return void onMedia(tab, m.media); // (videos its page plays, found: Download videos; a context menu's media is a word)
  if (m.login) return void onLogin(tab, m.login); // (a login submitted, or a login field clicked: passwords)
  if ("released" in m) return void tab.onReleased?.(m.released); // (its page let go of: releaseTab)
  // (A page to adopt that isn't this salir's (the window let go of it in another: one on a temporary
  // profile then), or gone: its address loaded instead.)
  if (typeof m.error === "string" && tab.adopting) {
    tab.adopting = false;
    tab.view?.remove();
    tab.box?.remove();
    return void makeView(tab, { url: tab.url });
  }
  tab.adopting = false; // (adopted: its page's own news coming)
  const here = tab === state.here;
  // (A page opening reports a blank one first: the address it's opening kept meanwhile, not "New tab".)
  const blank = (u) => !u || u === "about:blank";
  if ("address" in m && !(blank(m.address) && tab.url && !blank(tab.url))) {
    tab.url = m.address;
    tab.found = null;
    tab.icon = null;
    // A site's zoom, as it was left there.
    const z = state.zoom[hostOf(tab.url)] ?? 0;
    if (z !== tab.zoom) tab.view.send({ zoom: (tab.zoom = z) });
    tab.visitPending = true;
    updateTabElement(tab);
    if (here) updateToolbar();
  }
  if ("title" in m && !(blank(m.title) && tab.loading)) {
    tab.title = m.title;
    updateTabElement(tab);
    if (here) document.title = tab.title || shown(tab.url) || "New tab";
    if (!tab.visitPending && tab.url) post("/api/title", { url: tab.url, title: tab.title }).catch(() => {});
  }
  if ("icons" in m) {
    tab.icon = m.icons[0] ?? null;
    if (tab.icon && (PRIVATE || state.incognito) && !tab.icon.startsWith("data:")) privateIcon(tab, tab.icon);
    updateTabElement(tab);
  }
  if ("loading" in m) {
    Object.assign(tab, { loading: m.loading, back: m.back, forward: m.forward });
    if (!m.loading) for (const done of tab.loadedWaiters?.splice(0) ?? []) done(); // (loaded(): what waits for it)
    if (!m.loading && tab.authPending) setTimeout(() => keepAuth(tab), 500); // (a site's login taken: kept)
    // (A YouTube page loaded, videos waiting to be on YouTube's playlist: in it, now.)
    if (!m.loading && state.youtube?.pending && hostOf(tab.url) === "www.youtube.com") syncYouTube(true);
    if (!m.loading && tab.visitPending) {
      tab.visitPending = false;
      post("/api/visit", { url: tab.url, title: tab.title, typed: tab.typed }).catch(() => {});
      tab.typed = false;
    }
    updateTabElement(tab);
    if (here) updateToolbar();
  }
  if ("progress" in m && here) progress(m.progress, tab.loading);
  if ("status" in m && here) {
    $("#status").textContent = m.status;
    $("#status").hidden = !m.status;
  }
  if (m.error && here) notice(`${hostOf(m.error.url) || m.error.url}: ${m.error.text || m.error.code}`);
  if (m.popup) {
    const bg = m.popup.disposition === "background";
    // (A YouTube video middle-clicked: to the playlist, not a tab; the page it'd be, not made.)
    if (bg && keepsPlaylist() && youtubeVideo(m.popup.url)) tab.view.send({ discardPopup: m.popup.id }), addToPlaylist(m.popup.url);
    else newTab(m.popup.url, { adopt: m.popup.id, background: bg, after: tab });
  }
  // A popup salir didn't open (an ad's: the lists' popup rules, or opened by a listener on a whole
  // page, as popunders are): said, once a while for a site, to be opened if it was wanted.
  if (m.popupBlocked) {
    const { url } = m.popupBlocked, key = hostOf(tab.url);
    if (Date.now() - (popupsTold.get(key) ?? 0) > 15_000) {
      popupsTold.set(key, Date.now());
      notice(`Blocked a pop-up${url && /^https?:/.test(url) ? ` to ${hostOf(url)}` : ""}`, /^https?:/.test(url) ? [["Open it", () => newTab(url, { after: tab })]] : []);
    }
  }
  // A link it opened elsewhere (middle- or Ctrl-clicked): a tab after it, behind or in front (a
  // window: a tab too); a YouTube video's, middle-clicked, to the playlist instead.
  if (m.openUrl) {
    const { url, disposition } = m.openUrl;
    if (disposition === "background" && keepsPlaylist() && youtubeVideo(url)) addToPlaylist(url);
    else newTab(url, { background: disposition === "background", after: tab });
  }
  if (m.handOff) handOff(tab, m.handOff);
  if (m.notificationAsk) askNotifications(tab, m.notificationAsk.origin);
  if (m.notification) post("/api/notify", { window: WINDOW_ID, tab: tab.id, notification: m.notification }).catch(() => {});
  if (m.notificationClose) post("/api/notify-close", { id: m.notificationClose.id }).catch(() => {});
  if (m.closed) close(tab);
  if (m.focused !== undefined) tab.focusedWeb = m.focused;
  if (m.focused && here && editing()) doneEditing(), updateToolbar(); // (the page has the keyboard: what's typed is left)
  // (The page has the keyboard, clicked into: the address bar left, not drawn selected.)
  if (m.focused && here) {
    if (document.activeElement === address) address.blur();
    address.setSelectionRange(address.value.length, address.value.length);
  }
  if (m.pointerdown !== undefined) closePopovers();
  if (m.key) CLIPBOARD_KEYS[m.key] ? webClipboard(tab, CLIPBOARD_KEYS[m.key]) : runKey(m.key);
  if (m.copied) copyText(m.copied);
  if (m.menu) contextMenu(tab, m.menu);
  if (m.process) tab.pid = m.process.pid; // (its page's process: View load)
  if (m.dialog) jsDialog(tab, m.dialog);
  if (m.auth) authDialog(tab, m.auth);
  if (m.files) chooseFiles(tab, m.files);
  if (m.download) onDownload(m.download);
  if (m.found && here) found(m.found);
  if (m.pdf) printed(m.pdf);
  if ("fullscreen" in m) fullscreen(m.fullscreen, tab);
}

// A private window's tab's icon: read in its page (its profile's request, nothing of it kept
// here), given as the picture itself; none if the page may not fetch it (the site's letter).
async function privateIcon(tab, url) {
  tab.icon = null;
  const at = tab.url;
  const read = async (u) => {
    const r = await fetch(u);
    const b = await r.blob();
    if (!r.ok || b.size > 100_000) return null;
    return await new Promise((done) => {
      const f = new FileReader();
      f.onload = () => done(f.result);
      f.onerror = () => done(null);
      f.readAsDataURL(b);
    });
  };
  const r = await cdp(tab.view, "Runtime.evaluate", { expression: `(${read.toString()})(${JSON.stringify(url)})`, awaitPromise: true, returnByValue: true }).catch(() => null);
  const data = r?.result?.result?.value;
  if (typeof data !== "string" || !/^data:image\//.test(data) || tab.url !== at || !state.tabs.includes(tab)) return;
  tab.icon = data;
  updateTabElement(tab);
}

function progress(p, loading) {
  const bar = $("#progress");
  bar.classList.toggle("on", loading && p < 1);
  bar.style.transform = `scaleX(${loading ? Math.max(0.05, p) : 1})`;
}

// ---------------------------------------------------------------- the toolbar

const address = $("#address");

function updateToolbar() {
  const tab = state.here;
  if (!tab) return;
  $("#btn-back").disabled = !tab.back;
  $("#btn-forward").disabled = !tab.forward;
  const reload = $("#btn-reload");
  reload.innerHTML = icon(tab.loading ? "x" : "rotate-cw");
  reload.dataset.tip = tab.loading ? "Stop (Esc)" : "Reload (F5) · without the cache: Ctrl+F5";
  reload.disabled = !tab.view;
  // (Not while something typed in it isn't gone to yet: focus alone stays there after Enter, the
  // keyboard given to the page, and the address shown never followed the page again.)
  if (!editing()) address.value = shown(tab.url) || (internalOf(tab.url) ? tab.url : "");
  const secure = /^https:/.test(tab.url);
  $("#address-icon").innerHTML = `<use href="#i-${secure ? "lock" : tab.view ? "globe" : "search"}"/>`;
  $("#address-icon").classList.toggle("secure", secure);
  const bm = tab.view && bookmarkOf(tab.url);
  $("#btn-star").classList.toggle("on", !!bm);
  $("#btn-star").disabled = !tab.view;
  const z = Math.round(Math.pow(1.2, tab.zoom) * 100);
  $("#zoom-badge").hidden = !tab.view || Math.abs(tab.zoom) < 0.01;
  $("#zoom-badge").textContent = `${z}%`;
  progress(tab.loading ? 0.1 : 1, tab.loading);
  $("#btn-home").hidden = !state.settings.home;
  // The shield: ads blocked and salir's scripts in this site's pages, or (clicked) left as it is.
  const site = tab.view && /^https?:/.test(tab.url) ? hostOf(tab.url) : "";
  const off = !!site && !!state.unblocked?.hosts.includes(site);
  $("#blocked").hidden = !site || !state.unblocked || (!off && !(state.settings.blockAds && state.adblock));
  $("#blocked").classList.toggle("off", off);
  $("#blocked").innerHTML = `<svg><use href="#i-${off ? "shield-off" : "shield-check"}"/></svg>`;
  $("#blocked").title = off ? `Nothing blocked on ${site}, nothing put in its pages: click to block its ads again` : `Ads and trackers blocked on ${site}: click to leave the site as it is (nothing blocked, nothing put in its pages)`;
}

function go(text, { tab = state.here, typed = false } = {}) {
  const url = addressFor(text);
  if (!url) return;
  closeSuggest();
  if (internalOf(url) !== null && internalOf(url) !== "newtab") return openInternal(internalOf(url));
  if (!tab.view) {
    tab.url = url;
    tab.typed = typed;
    makeView(tab, { url });
    show(tab);
  } else {
    tab.typed = typed;
    tab.view.send({ go: url });
  }
  tab.url = url;
  updateToolbar();
  keyboardToView(tab);
}

// The keyboard to the browser's page (from whichever web view has it: salir's to know).
// The keyboard to `tab`'s web page: the address bar left (blurred, its selection gone: it isn't
// drawn selected while the page has the keys; focused again, all of it selected).
function keyboardToView(tab) {
  if (!tab?.view) return;
  if (document.activeElement === address) address.blur();
  address.setSelectionRange(address.value.length, address.value.length);
  tab.view.send({ focus: true });
}

function keyboardToPage() {
  for (const t of state.tabs) if (t.focusedWeb || t.view) t.view?.send({ focus: false }); // (whichever had it)
}

function focusAddress(select = true) {
  closePopovers();
  keyboardToPage();
  address.focus();
  if (select) address.select();
}

function focusAddressOrSearch() {
  keyboardToPage();
  focusAddress();
}

address.addEventListener("focus", () => setTimeout(() => document.activeElement === address && address.select())); // (all of it: the address to type over)
// Typed in, not gone to yet: the address bar's own till Enter, Escape, or the keyboard elsewhere.
function editing() {
  return document.activeElement === address && address.dataset.editing === "1";
}
function doneEditing() {
  delete address.dataset.editing;
}
// Its right-click menu's own: what's on the clipboard gone to (an address, or searched for).
fieldMenuItems(address, [{ label: "Paste and go", paste: true, run: (text) => {
  doneEditing();
  address.value = text.trim();
  go(address.value, { tab: state.here, typed: true });
} }]);
address.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    const sel = $("#suggest button.sel");
    if (sel && !$("#suggest").hidden) return sel.click();
    const where = e.altKey ? newTab("") : state.here;
    doneEditing();
    go(address.value, { tab: where, typed: true });
  } else if (e.key === "Escape") {
    if (!$("#suggest").hidden) return closeSuggest();
    doneEditing();
    address.value = shown(state.here?.url ?? "");
    keyboardToView(state.here);
  } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    moveSuggestion(e.key === "ArrowDown" ? 1 : -1);
  }
});
address.addEventListener("input", () => ((address.dataset.editing = "1"), suggest(address.value)));
address.addEventListener("blur", () => (doneEditing(), setTimeout(() => !$("#suggest").matches(":hover") && closeSuggest(), 150)));

$("#btn-back").addEventListener("click", () => state.here?.view?.send({ back: true }));
$("#btn-forward").addEventListener("click", () => state.here?.view?.send({ forward: true }));
$("#btn-reload").addEventListener("click", (e) => {
  const t = state.here;
  if (!t?.view) return;
  t.view.send(t.loading ? { stop: true } : { reload: e.ctrlKey || e.shiftKey });
});
$("#btn-home").addEventListener("click", () => go(state.settings.home));
$("#btn-newtab").addEventListener("click", () => newTab(""));
$("#btn-star").addEventListener("click", () => bookmarkPage());
$("#zoom-badge").addEventListener("click", () => zoom(0));

$("#blocked").addEventListener("click", unblock);
$("#btn-menu").addEventListener("click", (e) => {
  const r = e.currentTarget.getBoundingClientRect();
  mainMenu(r.right, r.bottom + 4);
});

// ---------------------------------------------------------------- suggestions

let suggestSeq = 0, suggestAsked = null;

// What's typed: its own pages and bookmarks at once; the search engine's suggestions as they come
// (asked apart, and not waited for: they were, a second and a half at worst, with each key typed
// asking again and the last answer's the one shown). The ones asked for before, dropped.
async function suggest(text) {
  const seq = ++suggestSeq;
  const t = text.trim();
  suggestAsked?.abort();
  if (!t) return closeSuggest();
  const { signal } = (suggestAsked = new AbortController());
  const ask = (part) => api(`/api/suggest?part=${part}&q=${encodeURIComponent(t)}`, { signal }).catch(() => ({}));
  const stale = () => seq !== suggestSeq || document.activeElement !== address;
  const searches = ask("searches");
  const local = await ask("local");
  if (stale()) return;
  showSuggestions(t, { pages: local.pages ?? [], bookmarks: local.bookmarks ?? [], searches: [] });
  const more = (await searches).searches ?? [];
  // (Not under a suggestion already gone down to with the arrows.)
  if (stale() || !more.length || $("#suggest .sel") !== $("#suggest").firstElementChild) return;
  showSuggestions(t, { pages: local.pages ?? [], bookmarks: local.bookmarks ?? [], searches: more });
}

function showSuggestions(t, local) {
  const box = $("#suggest");
  const items = [];
  const typed = addressFor(t);
  const isSearch = typed === searchUrl(t);
  items.push({ kind: isSearch ? "search" : "go", text: t, url: typed });
  const seen = new Set([typed]);
  for (const b of local.bookmarks) if (!seen.has(b.url)) seen.add(b.url), items.push({ kind: "bookmark", text: b.title, url: b.url });
  for (const p of local.pages) if (!seen.has(p.url)) seen.add(p.url), items.push({ kind: "page", text: p.title, url: p.url });
  for (const s of local.searches) if (s.toLowerCase() !== t.toLowerCase()) items.push({ kind: "search", text: s, url: searchUrl(s) });
  box.replaceChildren(...items.slice(0, 10).map((it, i) => {
    const b = document.createElement("button");
    if (i === 0) b.classList.add("sel");
    if (it.kind === "search") b.innerHTML = `${icon("search")}<span class="t">${esc(it.text)}</span><span class="u">${esc(state.engines[state.settings.search]?.name ?? "Search")}</span>`;
    else {
      b.append(it.kind === "go" ? document.createRange().createContextualFragment(icon("globe")) : favicon(it.url, null));
      b.insertAdjacentHTML("beforeend", `<span class="t">${esc(it.text || it.url)}</span><span class="u">${esc(it.kind === "go" ? "" : it.url)}</span>`);
      if (it.kind === "bookmark") b.insertAdjacentHTML("beforeend", icon("star"));
    }
    b.addEventListener("mousedown", (e) => e.preventDefault()); // (the address keeps the keyboard)
    b.addEventListener("click", () => go(it.url, { typed: true }));
    return b;
  }));
  const r = $("#address-wrap").getBoundingClientRect();
  Object.assign(box.style, { left: `${r.left}px`, top: `${r.bottom + 4}px`, width: `${r.width}px` });
  if (box.hidden) overlay(true);
  box.hidden = false;
}

function moveSuggestion(by) {
  const all = [...$("#suggest").querySelectorAll("button")];
  if (!all.length) return;
  const i = all.findIndex((b) => b.classList.contains("sel"));
  const next = all[(i + by + all.length) % all.length];
  all.forEach((b) => b.classList.toggle("sel", b === next));
  const u = $(".u", next)?.textContent;
  address.value = u && /^[a-z]+:/i.test(u) ? u : $(".t", next).textContent;
}

function closeSuggest() {
  if ($("#suggest").hidden) return;
  $("#suggest").hidden = true;
  overlay(false);
}

// While something of the browser's is shown over the web view, its pointer is the browser's, and
// the keyboard; shut, the keyboard's the page's again (unless a field of the browser's has it).
// (And the kit's: a text field's right-click menu.)
addEventListener("kit-popover", (e) => overlay(e.detail));
function overlay(open) {
  const had = state.overlays;
  state.overlays = Math.max(0, state.overlays + (open ? 1 : -1));
  // (Told as it changes: the first shown, the last shut; not every tab again for each.)
  if (!had !== !state.overlays) for (const t of state.tabs) t.view?.send({ input: state.overlays === 0 });
  if (open) keyboardToPage();
  else if (!state.overlays) {
    setTimeout(() => {
      if (!state.overlays && !document.activeElement?.closest?.("input, textarea, select")) keyboardToView(state.here);
    });
  }
}

// A web page's copy, cut, paste: its selection read in it (salir: {copied}), the clipboard's text typed in.
async function webClipboard(tab, what) {
  if (!tab?.view) return;
  if (what === "paste") {
    const text = await pasteText();
    if (text) tab.view.send({ paste: text });
  } else tab.view.send({ copy: true, cut: what === "cut" });
}

// The browser's own fields' (and pages') copy, cut, paste: through the desktop's clipboard too.
async function fieldClipboard(what) {
  const el = document.activeElement;
  const field = el?.matches?.("input, textarea") ? el : null;
  if (what === "paste") {
    if (!field) return;
    const text = await pasteText();
    if (!text) return;
    field.focus();
    document.execCommand("insertText", false, field.tagName === "INPUT" ? text.replace(/\r?\n/g, " ").trim() : text);
    return;
  }
  const text = field ? field.value.slice(field.selectionStart, field.selectionEnd) : String(getSelection());
  if (!text) return;
  await copyText(text);
  if (what === "cut" && field) document.execCommand("delete");
}

// ---------------------------------------------------------------- menus

const menu = $("#menu");

/** A menu at (x, y): [{label, key, run, disabled, icon} | null (a line) | {html}]. */
function openMenu(x, y, items, { right = false, onClose = null } = {}) {
  closePopovers();
  menuClosed = onClose;
  menu.replaceChildren(...items.filter((it) => it !== undefined).map((it) => {
    if (it === null) return document.createElement("hr");
    if (it.element) return it.element;
    const b = document.createElement("button");
    if (it.icon instanceof Node) b.append(it.icon);
    else if (it.icon) b.insertAdjacentHTML("beforeend", icon(it.icon));
    b.insertAdjacentHTML("beforeend", `<span class="l"${it.bold ? ' style="font-weight:600"' : ""}>${esc(it.label)}</span>${it.key ? `<span class="k">${esc(it.key)}</span>` : ""}`);
    b.disabled = !!it.disabled;
    if (it.bookmark) b.addEventListener("pointerdown", (e) => dragBookmark(it.bookmark, b, e, { fromMenu: true })); // (to the bookmarks bar)
    b.addEventListener("click", () => {
      if (dragged()) return;
      if (!it.keep) closeMenu();
      it.run?.();
    });
    return b;
  }));
  menu.hidden = false;
  overlay(true);
  const w = menu.offsetWidth, h = menu.offsetHeight;
  menu.style.left = `${Math.max(4, Math.min(right ? x - w : x, innerWidth - w - 4))}px`;
  menu.style.top = `${Math.max(4, Math.min(y, innerHeight - h - 4))}px`;
}

let menuClosed = null; // (the open menu's onClose)
function closeMenu() {
  if (menu.hidden) return;
  menu.hidden = true;
  overlay(false);
  const done = menuClosed;
  menuClosed = null;
  done?.();
}

function closePopovers() {
  closeMenu();
  closeSuggest();
}

addEventListener("pointerdown", (e) => {
  if (!menu.hidden && !menu.contains(e.target)) closeMenu();
}, true);
addEventListener("blur", closePopovers);

function mainMenu(x, y) {
  const tab = state.here;
  const z = Math.round(Math.pow(1.2, tab?.zoom ?? 0) * 100);
  const zoomRow = document.createElement("div");
  zoomRow.className = "zoomrow";
  zoomRow.innerHTML = `<span class="l">Zoom</span><button data-z="-1">${icon("minus")}</button><span class="v">${z}%</span><button data-z="1">${icon("plus")}</button>`;
  zoomRow.querySelectorAll("button").forEach((b) => b.addEventListener("click", () => {
    zoomStep(Number(b.dataset.z));
    $(".v", zoomRow).textContent = `${Math.round(Math.pow(1.2, state.here.zoom) * 100)}%`;
  }));
  if (!tab?.view) zoomRow.querySelectorAll("button").forEach((b) => (b.disabled = true));
  openMenu(x, y, [
    { label: "New tab", key: "Ctrl+T", icon: "plus", run: () => newTab("") },
    { label: "New window", key: "Ctrl+N", icon: "external-link", run: () => post("/api/window", {}) },
    { label: "New private window", key: "Ctrl+Shift+N", icon: "venetian-mask", run: () => post("/api/window", { private: true }) },
    null,
    { label: "History", key: "Ctrl+H", icon: "clock", run: () => openInternal("history") },
    { label: "Bookmarks", key: "Ctrl+Shift+O", icon: "bookmark", run: () => openInternal("bookmarks") },
    ...(keepsPasswords() ? [{ label: "Passwords", icon: "key-round", run: () => openInternal("passwords") }] : []),
    { label: "Downloads", key: "Ctrl+J", icon: "download", run: () => openInternal("downloads") },
    ...(keepsPlaylist() ? [{ label: "Playlist", icon: "list-video", run: () => openInternal("playlist") }] : []),
    { label: "System load", icon: "activity", run: () => openInternal("load") },
    { label: "Download videos", icon: "film", run: () => videosMenu() },
    { label: "AI", icon: "bot", run: () => openInternal("ai") },
    { label: "Userscripts", icon: "code", run: () => openInternal("userscripts") },
    { label: "Sessions (saved, encrypted)", icon: "lock", run: () => openInternal("sessions") },
    null,
    { element: zoomRow },
    { label: "Find in page", key: "Ctrl+F", icon: "search", run: openFind, disabled: !tab?.view },
    { label: "Print (to a PDF)", key: "Ctrl+P", icon: "printer", run: print, disabled: !tab?.view },
    { label: "Save page", key: "Ctrl+S", icon: "file-down", run: () => startDownload(tab, tab.url), disabled: !tab?.view },
    state.tools?.ytdlp ? { label: "Save the page's video (yt-dlp)", icon: "download", run: () => savePageVideo(tab), disabled: !tab?.view } : undefined,
    // (The page in a window of its own, Chromium's: nothing of salir's between it and the screen,
    // as fast as in Chrome (a heavy WebGPU page); no browser around it. Its links: tabs here.)
    { label: "Open as app window", icon: "app-window", run: () => openAppWindow(tab), disabled: !tab?.view || !/^(https?|file):/i.test(tab?.url ?? "") },
    { label: "Fullscreen", key: "F11", icon: "maximize", run: () => fullscreen(!document.body.classList.contains("fullscreen")) },
    { label: "Developer tools", key: "F12", icon: "square-terminal", run: () => tab.view.send({ devtools: true }), disabled: !tab?.view },
    null,
    { label: barMode() === "always" ? "Hide the bookmarks bar" : "Always show the bookmarks bar", key: "Ctrl+Shift+B", icon: "bookmark", run: toggleBar },
    { label: "Settings", icon: "settings", run: () => openInternal("settings") },
    null,
    { label: "Exit", icon: "power", run: () => post("/api/exit", ownSession()).catch((err) => notice(`It couldn't exit: ${err.message}`)) },
  ], { right: true });
}

// `tab`'s page in a window of its own (the engine's: Chromium's own window, in this window's web
// profile: its logins; a private window's, in memory with it). Loaded again there, not moved.
function openAppWindow(tab) {
  post("/api/app-window", { url: tab.url, profile: PRIVATE || state.incognito ? `private-${WINDOW_ID}` : "default" }).catch((err) => notice(`It couldn't be opened: ${err.message}`));
}

// A web page's context menu (what's under the pointer: a link, a picture, a selection, a field).
function contextMenu(tab, m) {
  // (Where it was right-clicked: the view's own pixels, its zoom in them already.)
  const r = tab.box.getBoundingClientRect();
  const x = r.left + m.x, y = r.top + m.y;
  const items = [];
  // (A misspelled word right-clicked: the dictionary's words for it, one picked put in its place.)
  if (m.misspelled) {
    const words = (m.suggestions ?? []).slice(0, 6);
    for (const w of words) items.push({ label: w, bold: true, run: () => tab.view.send({ replaceMisspelling: w }) });
    if (!words.length) items.push({ label: "No suggestions", disabled: true, run: () => {} });
    items.push({ label: `Add “${m.misspelled}” to the dictionary`, run: () => tab.view.send({ addToDictionary: m.misspelled }) }, null);
  }
  if (m.link) {
    items.push(
      { label: "Open link in new tab", run: () => newTab(m.link, { background: true, after: tab }) },
      { label: "Open link in new window", run: () => post("/api/window", { url: m.link, private: PRIVATE }) },
      { label: "Open link in private window", run: () => post("/api/window", { url: m.link, private: true }) },
      ...(keepsPlaylist() && youtubeVideo(m.link) ? [{ label: "Add to the playlist", run: () => addToPlaylist(m.link) }] : []),
      { label: "Copy link address", run: () => copyText(m.link) },
      { label: "Save link", run: () => startDownload(tab, m.link) },
      null,
    );
  }
  // A video: saved (a file as any download; a stream put together by ffmpeg), or what plays on the
  // page saved by yt-dlp (YouTube's, a site's player's that's no address of its own).
  const video = m.video || (m.media === "video" && /^https?:/i.test(m.src) ? m.src : null);
  if (video) {
    items.push({ label: "Save video", run: () => saveVideo(tab, video, m.frame, !!m.video) }, { label: "Copy video address", run: () => copyText(video) });
  }
  if ((video || m.media === "video") && state.tools?.ytdlp) items.push({ label: "Save the page's video (yt-dlp)", run: () => savePageVideo(tab) });
  if (video || m.media === "video") items.push({ label: "Video stats", run: () => tab.view.send({ videoStats: true }) }); // (over it: shown or hidden again)
  if (video || m.media === "video") items.push(null);
  if (m.media === "image" && m.src) {
    items.push(
      { label: "Open image in new tab", run: () => newTab(m.src, { background: true, after: tab }) },
      { label: "Save image", run: () => startDownload(tab, m.src) },
      { label: "Copy image address", run: () => copyText(m.src) },
      null,
    );
  }
  if (m.editable) {
    for (const it of [["Undo", "undo", "Ctrl+Z"], ["Redo", "redo", "Ctrl+Shift+Z"], null, ["Cut", "cut", "Ctrl+X"], ["Copy", "copy", "Ctrl+C"], ["Paste", "paste", "Ctrl+V"], ["Select all", "selectAll", "Ctrl+A"]]) {
      const [label, edit, key] = it ?? [];
      items.push(label ? { label, key, run: () => (["cut", "copy", "paste"].includes(edit) ? webClipboard(tab, edit) : tab.view.send({ edit })) } : null);
    }
    items.push(null);
  } else if (m.selection) {
    const s = m.selection.trim();
    items.push(
      { label: "Copy", key: "Ctrl+C", run: () => webClipboard(tab, "copy") },
      { label: `Search ${state.engines[state.settings.search]?.name ?? ""} for “${s.length > 30 ? s.slice(0, 30) + "…" : s}”`, run: () => newTab(searchUrl(s), { after: tab }) },
      null,
    );
  }
  if (!m.link && !m.editable && !m.selection && m.media !== "image") {
    items.push(
      { label: "Back", key: "Alt+←", run: () => tab.view.send({ back: true }), disabled: !tab.back },
      { label: "Forward", key: "Alt+→", run: () => tab.view.send({ forward: true }), disabled: !tab.forward },
      { label: "Reload", key: "F5", run: () => tab.view.send({ reload: false }) },
      null,
      { label: "Save page", key: "Ctrl+S", run: () => startDownload(tab, tab.url) },
      { label: "Print (to a PDF)", key: "Ctrl+P", run: print },
      { label: "View page source", key: "Ctrl+U", run: () => newTab(`view-source:${tab.url}`, { after: tab }) },
      null,
    );
  }
  items.push({ label: "Inspect", key: "F12", run: () => tab.view.send({ devtools: true }) });
  while (items[0] === null) items.shift();
  openMenu(x, y, items.filter((it, i) => !(it === null && items[i + 1] === null)));
}

// ---------------------------------------------------------------- dialogs, files

const dialog = $("#dialog");
const dialogQueue = [];

function jsDialog(tab, d) {
  dialogQueue.push({ tab, d });
  if (!dialog.open) nextDialog();
}

function nextDialog() {
  const item = dialogQueue.shift();
  if (!item) return;
  const { tab, d } = item;
  if (tab !== state.here) select(tab);
  $("#dialog-origin").textContent = hostOf(d.origin) || d.origin;
  $("#dialog-message").textContent = d.message;
  const input = $("#dialog-input");
  input.hidden = d.type !== "prompt";
  input.value = d.value ?? "";
  $("#dialog-cancel").hidden = d.type === "alert";
  overlay(true);
  dialog.showModal();
  (d.type === "prompt" ? input : $("#dialog-ok")).focus();
  dialog.onclose = () => {
    overlay(false);
    tab.view?.send({ dialog: { id: d.id, ok: dialog.returnValue === "ok", text: input.value } });
    keyboardToView(tab);
    nextDialog();
  };
}

// A site's login asked for (HTTP auth): asked in its tab (phil's own box, not the page's: a saved
// login of the site's filled in at once, another picked by its username), answered; kept (asked:
// its box ticked) in a normal window.
async function authDialog(tab, a) {
  const box = $("#auth-dialog");
  // (One at a time; taken before anything's waited for: two asked together both got past "is it
  // open", the first never answered and the pages left without the pointer.)
  if (box.open || authAsking) return void tab.view?.send({ auth: { id: a.id, cancel: true } });
  authAsking = true;
  try {
    await askAuth(tab, a, box);
  } catch (err) {
    authAsking = false;
    tab.view?.send({ auth: { id: a.id, cancel: true } });
    throw err;
  }
}
let authAsking = false;
async function askAuth(tab, a, box) {
  if (tab !== state.here) select(tab);
  let origin;
  try {
    origin = new URL(a.origin).origin;
  } catch {
    origin = `https://${a.host}`;
  }
  // (Asked again soon after it was answered: the login given wasn't taken; not kept.)
  a.wrong = !!tab.authAnswered && tab.authAnswered.origin === origin && Date.now() - tab.authAnswered.at < 15_000;
  if (a.wrong) tab.authPending = null;
  const keeps = keepsPasswords() && !a.proxy;
  $("#auth-origin").textContent = a.proxy ? `The proxy ${a.host}` : hostOf(origin) || a.host;
  $("#auth-message").textContent = (a.wrong ? "didn't take that username and password. " : "") + (a.realm ? `It asks you to log in (“${a.realm}”).` : "It asks you to log in.");
  const user = $("#auth-user"), pass = $("#auth-pass");
  user.value = pass.value = "";
  $("#auth-save-row").hidden = !keeps;
  const usernames = keeps ? (await api(`/api/passwords?origin=${encodeURIComponent(origin)}`).catch(() => ({ usernames: [] }))).usernames : [];
  $("#auth-users").replaceChildren(...usernames.map((u) => Object.assign(document.createElement("option"), { value: u })));
  const fillFor = async (u) => {
    if (!usernames.includes(u)) return;
    pass.value = (await post("/api/passwords/reveal", { origin, username: u }).catch(() => null))?.password ?? "";
  };
  user.onchange = () => fillFor(user.value);
  if (usernames.length) (user.value = usernames[0]), await fillFor(usernames[0]);
  overlay(true);
  box.returnValue = "";
  box.showModal();
  (user.value ? pass : user).focus();
  box.onclose = () => {
    authAsking = false;
    overlay(false);
    const ok = box.returnValue === "ok";
    tab.view?.send({ auth: ok ? { id: a.id, username: user.value, password: pass.value } : { id: a.id, cancel: true } });
    tab.authAnswered = ok ? { origin, at: Date.now() } : null;
    // (Kept once it's taken: its page loaded, not asked again (a wrong one: asked, "wrong").)
    tab.authPending = ok && keeps && $("#auth-save").checked && pass.value ? { origin, username: user.value, password: pass.value, known: usernames.includes(user.value) } : null;
    user.value = pass.value = "";
    keyboardToView(tab);
  };
}

// A site's login (authDialog) its page took: kept (asked: its box's tick), unless kept as it is.
async function keepAuth(tab) {
  const p = tab.authPending;
  tab.authPending = null;
  if (!p) return;
  const kept = p.known ? (await post("/api/passwords/reveal", { origin: p.origin, username: p.username }).catch(() => null))?.password : null;
  if (kept !== p.password) post("/api/passwords", { origin: p.origin, username: p.username, password: p.password }).catch((err) => notice(`It couldn't be kept: ${err.message}`));
}

async function chooseFiles(tab, f) {
  const { paths } = await post("/api/choose", { mode: f.mode }).catch(() => ({ paths: [] }));
  tab.view?.send({ files: { id: f.id, paths } });
}

// ---------------------------------------------------------------- find

const find = $("#find");

function openFind() {
  const tab = state.here;
  if (!tab?.view) return;
  $("#findbar").hidden = false;
  keyboardToPage();
  find.focus();
  find.select();
  if (find.value) runFind(true, false);
}

function closeFind() {
  if ($("#findbar").hidden) return;
  $("#findbar").hidden = true;
  state.here?.view?.send({ findStop: true });
  keyboardToView(state.here);
}

function runFind(forward = true, next = true) {
  const tab = state.here;
  if (!tab?.view) return;
  if ($("#findbar").hidden) return openFind();
  tab.view.send({ find: { text: find.value, forward, next, matchCase: false } });
  if (!find.value) found({ count: 0, active: 0, final: true });
}

function found({ count, active, final }) {
  $("#find-count").textContent = find.value ? (count ? (active ? `${active} of ${count}` : `${count} found`) : final ? "Not found" : "") : "";
  find.classList.toggle("none", !!find.value && final && !count);
}

find.addEventListener("input", () => runFind(true, false));
find.addEventListener("keydown", (e) => {
  if (e.key === "Enter") e.preventDefault(), runFind(!e.shiftKey, true);
  else if (e.key === "Escape") e.preventDefault(), closeFind();
});
$("#btn-find-next").addEventListener("click", () => runFind(true, true));
$("#btn-find-prev").addEventListener("click", () => runFind(false, true));
$("#btn-find-close").addEventListener("click", closeFind);

// ---------------------------------------------------------------- zoom, print, fullscreen

function zoomStep(by) {
  const tab = state.here;
  if (!tab?.view) return;
  const now = Math.pow(1.2, tab.zoom);
  const i = ZOOMS.findIndex((f) => f >= now - 0.001);
  const next = by > 0 ? ZOOMS.find((f) => f > now + 0.001) : [...ZOOMS].reverse().find((f) => f < now - 0.001);
  zoom(level(next ?? ZOOMS[i]));
}

function zoom(lvl) {
  const tab = state.here;
  if (!tab?.view) return;
  tab.zoom = Math.abs(lvl) < 0.01 ? 0 : lvl;
  tab.view.send({ zoom: tab.zoom });
  const host = hostOf(tab.url);
  // (Every tab on that site with it: as browsers do.)
  for (const t of state.tabs) if (t !== tab && t.view && hostOf(t.url) === host) t.view.send({ zoom: (t.zoom = tab.zoom) });
  if (tab.zoom) state.zoom[host] = tab.zoom;
  else delete state.zoom[host];
  put("/api/zoom", { host, level: tab.zoom });
  updateToolbar();
}

const put = (path, body) => post(path, body, "PUT").catch(() => {});

async function print() {
  const tab = state.here;
  if (!tab?.view) return;
  const { path } = await api(`/api/print-path?title=${encodeURIComponent(tab.title || hostOf(tab.url))}`);
  tab.view.send({ pdf: path });
  notice("Printing to a PDF…");
}

function printed({ path, ok }) {
  if (!ok) return notice("The page couldn't be printed");
  notice("Printed to a PDF: it's open in your PDF viewer, to print from there", [["Open again", () => post("/api/open", { path })]]);
  post("/api/open", { path });
}

function fullscreen(on, tab = state.here) {
  document.body.classList.toggle("fullscreen", on);
  (tab ?? state.here)?.view?.send({ windowFullscreen: on });
}

// ---------------------------------------------------------------- downloads

// A video's address saved: a stream (HLS) by ffmpeg, as one MP4; a file as any download.
// A video (its stream's address, a playlist's whatever its name), saved as its player had it:
// `frame`, the page (a frame of it) it played in, its referrer.
// (One Chromium plays itself: a file, downloaded as any.)
function saveVideo(tab, url, frame = "", stream = true) {
  if (!stream) return startDownload(tab, url);
  notice("Saving the video…");
  post("/api/save-video", { url, referrer: frame || tab.url, title: tab.title, window: WINDOW_ID, userAgent: navigator.userAgent }).catch((err) => notice(`The video couldn't be saved: ${err.message}`));
}

// ---------------------------------------------------------------- download videos

// The videos a tab's page plays, as salir finds them (media.js: each frame's, as it fetches them:
// HLS playlists, DASH manifests, whole media files whatever they're named, <video>s' own),
// offered to save: the toolbar's button (pinnable, "videos" in pinnedPages; shown, unpinned,
// while its list's open), its count the page's, its list a click away; the main menu's Download
// videos opens it. Each saved as its player has it (save-video: yt-dlp, its frame the referrer,
// the browser's cookies), or the page as yt-dlp knows it.
const TOOLS = ["videos"];
let videosOpen = false, videosClosedAt = 0;
// (Its list or menu closed: the button hidden a moment later, not at once: a press on the button
// itself closes the list first (closeMenu, on pointerdown), and its right-click, its click, must
// still find it.)
const videosClosed = () => {
  videosOpen = false;
  videosClosedAt = performance.now();
  setTimeout(renderVideosButton, 250);
};

// (A frame's report: its whole list. The network's (salir's: its requests', its workers' too):
// what's new since, added.)
function onMedia(tab, m) {
  if (m.reset) {
    // (A page loading: its videos found again; its frames' sound gone with them.)
    tab.media = null;
    if (tab.audible?.size) tab.audible.clear(), updateTabElement(tab);
    if (tab === state.here) renderVideosButton();
    return;
  }
  tab.media ??= new Map();
  if (m.frame === "network") {
    const had = tab.media.get("network")?.items ?? [];
    tab.media.set("network", { ...m, url: tab.url, items: [...had, ...m.items.filter((i) => !had.some((h) => h.url === i.url))] });
  } else if (m.items.length) tab.media.set(m.frame, m);
  else tab.media.delete(m.frame);
  if (tab === state.here) renderVideosButton();
}

// A tab's videos: every frame's, the newest found first; a master playlist's parts not again.
function tabVideos(tab) {
  const by = new Map();
  for (const f of tab?.media?.values() ?? []) {
    for (const it of f.items) {
      const had = by.get(it.url);
      // (Found twice, by the page and the network: one, what each knew, a frame's address kept.)
      by.set(it.url, { ...had, ...it, variants: it.variants?.length ? it.variants : had?.variants, frame: had?.frame || f.url || tab.url, at: Math.max(had?.at ?? 0, it.at ?? 0) });
    }
  }
  return [...by.values()].sort((a, b) => b.at - a.at);
}

function renderVideosButton() {
  const b = $("#btn-videos");
  if (!b) return;
  if (!b.dataset.bound) {
    b.dataset.bound = "1";
    b.addEventListener("click", () => performance.now() - videosClosedAt > 300 && videosMenu()); // (open: closed by the press)
    b.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      // (Shown while its own menu's open too: its list's closing as this opens doesn't hide it.)
      openMenu(e.clientX, e.clientY, [
        { label: "Download videos", run: () => videosMenu() },
        null,
        { label: pinned("videos") ? "Unpin from the toolbar" : "Pin to the toolbar", run: () => pin("videos", !pinned("videos")) },
      ], { onClose: videosClosed });
      videosOpen = true;
      renderVideosButton();
    });
  }
  const n = state.here?.view ? tabVideos(state.here).length : 0;
  b.hidden = !(pinned("videos") || videosOpen);
  b.dataset.count = n ? String(n) : "";
  b.classList.toggle("here", videosOpen);
  b.title = `Download videos${n ? `: ${n} on this page` : ""} · right-click: ${pinned("videos") ? "unpin" : "pin"}`;
}

// A video's line: what it is (its best size, a playlist's; a file's type, size), where it's from.
function videoLabel(v) {
  let name = "";
  try {
    const u = new URL(v.url);
    name = `${u.host}${decodeURIComponent(u.pathname).split("/").filter(Boolean).slice(-1).map((s) => ` · ${s}`)[0] ?? ""}`;
  } catch {
    name = v.url;
  }
  if (name.length > 70) name = `${name.slice(0, 67)}…`;
  const best = v.variants?.[0];
  const what = v.kind === "hls" ? `Stream (HLS)${best?.height ? `, ${best.height}p` : ""}${v.variants?.length > 1 ? `, ${v.variants.length} sizes` : ""}`
    : v.kind === "dash" ? "Stream (DASH)"
    : `${(v.type || "").replace(/^(video|audio)\//, "").toUpperCase() || "Media"} file${v.size ? `, ${size(v.size)}` : ""}`;
  return { label: name, key: what };
}

function videosMenu() {
  const tab = state.here;
  videosOpen = true;
  renderVideosButton();
  const b = $("#btn-videos"), r = b.getBoundingClientRect();
  const list = tab?.view ? tabVideos(tab) : [];
  const items = [];
  if (tab?.view) items.push({ label: "This page's video (yt-dlp)", icon: "globe", key: "its best", run: () => savePageVideo(tab) });
  if (list.length) items.push(null);
  for (const v of list.slice(0, 30)) {
    const { label, key } = videoLabel(v);
    items.push({ label, key, icon: "film", run: () => saveVideo(tab, v.url, v.frame, true) });
  }
  if (!list.length) items.push({ label: tab?.view ? "No videos found on this page yet (play one)" : "Not a web page", disabled: true });
  openMenu(r.right, r.bottom + 4, items, { right: true, onClose: videosClosed });
}

// What plays on the page, saved by yt-dlp (its best video and sound in one file; logged in as the browser is).
function savePageVideo(tab) {
  if (!tab?.view) return;
  notice("Saving the page's video with yt-dlp…");
  post("/api/save-page-video", { page: tab.url, window: WINDOW_ID }).catch((err) => notice(`The video couldn't be saved: ${err.message}`));
}

// A download asked for (Save link, Ctrl+S): "Starting…" at once, till its first message comes
// (the server's answer can take a while); "Didn't start" if none does soon.
function startDownload(tab, url) {
  if (!tab?.view || !url) return;
  const key = `starting:${url}`;
  const name = decodeURIComponent(url.split(/[?#]/)[0].split("/").filter(Boolean).pop() || hostOf(url) || "download");
  state.starting.set(url, { key, url, name, at: Date.now(), state: "starting" });
  tab.view.send({ download: url });
  downloadChanged(state.starting.get(url));
  setTimeout(() => {
    const s = state.starting.get(url);
    if (!s) return;
    s.state = "nostart";
    downloadChanged(s);
    setTimeout(() => state.starting.get(url) === s && (state.starting.delete(url), dropDownloadRow(s.key), downloadsButton()), 8000);
  }, 30_000);
}

function onDownload(d) {
  const was = state.downloads.get(d.id);
  // (What was asked of it is done once its state says so.)
  const ui = was?.ui && !uiDone(was.ui, d.state) ? was.ui : null;
  // (Chromium's later messages can leave out what it said before: a canceled one's name, its path.)
  const given = Object.fromEntries(Object.entries(d).filter(([, v]) => v !== "" && v !== null && v !== undefined));
  const now = { ...was, ...given, ui, key: d.job ? d.id : `${WINDOW_ID}:${d.id}` }; // (a video saved: the server's id, as its list has it)
  state.downloads.set(d.id, now);
  const starting = state.starting.get(d.url);
  if (starting) state.starting.delete(d.url), dropDownloadRow(starting.key);
  if (!d.job) post("/api/download", { ...now, ui: undefined, key: undefined, window: WINDOW_ID }).catch(() => {}); // (a video saved: the server's own)
  if (d.state === "started") notice(`Downloading ${d.name}`, [["Downloads", () => openInternal("downloads")]]);
  if (d.state === "complete" && was?.state !== "complete") {
    notice(`Downloaded ${d.name}`, [["Open", () => post("/api/open", { path: d.path })], ["Show in folder", () => post("/api/open", { path: d.path, folder: true })]]);
  }
  if (d.state === "interrupted" && was?.state !== "interrupted") notice(`${now.name}: the download failed${now.error ? ` (${now.error})` : ""}`);
  if (d.state === "canceled" && was?.state !== "canceled") notice(`${now.name}: canceled`);
  downloadChanged(now);
}

const uiDone = (ui, st) => (ui === "canceling" && ["canceled", "complete", "interrupted"].includes(st)) || (ui === "pausing" && st === "paused") || (ui === "resuming" && st === "progress");

// Pause, resume, cancel: shown as asked ("Canceling…") till the download says it's done, at once.
function controlDownload(d, action) {
  const ui = { cancel: "canceling", pause: "pausing", resume: "resuming" }[action];
  d.ui = ui;
  downloadChanged(d);
  if (d.job) post("/api/job-cancel", { id: d.jobId }).catch(() => {});
  else state.tabs.find((t) => t.view)?.view.send({ downloadControl: { id: d.id, action } });
  setTimeout(() => {
    if (d.ui !== ui) return;
    d.ui = null; // (no answer: shown as it is)
    downloadChanged(d);
  }, 6000);
}

function downloadChanged(d) {
  downloadsButton();
  if (internalOf(state.here?.url) === "downloads" && !page.hidden) updateDownloadRow(d);
}

function downloadsButton() {
  const all = [...state.downloads.values()];
  const active = all.filter((d) => ["started", "progress"].includes(d.state));
  const starting = [...state.starting.values()].filter((s) => s.state === "starting").length;
  const b = $("#btn-downloads");
  b.classList.toggle("active", active.length + starting > 0);
  b.classList.toggle("waiting", starting > 0 || active.some((d) => !d.total || d.ui));
  const total = active.reduce((s, d) => s + (d.total || 0), 0), got = active.reduce((s, d) => s + (d.received || 0), 0);
  b.style.setProperty("--p", total ? got / total : 0);
  b.dataset.count = active.length + starting > 1 ? String(active.length + starting) : "";
  b.dataset.tip = active.length || starting ? `Downloads: ${active.length + starting} under way${total ? `, ${Math.round((got / total) * 100)}%` : ""} (Ctrl+J)` : "Downloads (Ctrl+J)";
  renderPageButtons();
}

const size = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : n >= 1e3 ? `${Math.round(n / 1e3)} kB` : `${n || 0} B`);

// The downloads page: its rows keyed by download, each changed in place as its download changes.
const downloadRows = new Map(); // key -> row

async function downloadsPage() {
  leavePage?.(); // (shown again: its connection to phil anew)
  page.innerHTML = `<div class="bp"><h1>Downloads <span class="grow"></span><button class="clear">Clear the list</button></h1>
    <section class="transfers phil-transfers" hidden><div class="heading">Through phil · downloads and torrents</div><div class="list"></div></section>
    <div class="heading">The browser's own</div><div class="list dl-list"></div></div>`;
  // (phil's, as they change: panda-dl's, downloads and torrents.)
  leavePage = philDownloads((list) => {
    const box = $(".phil-transfers", page);
    if (!box) return;
    box.hidden = !list.length;
    transferRows($(".list", box), list);
  });
  downloadRows.clear();
  const { downloads } = await api("/api/downloads").catch(() => ({ downloads: [] }));
  if (internalOf(state.here?.url) !== "downloads") return;
  const live = new Set([...state.downloads.values()].map((d) => d.key));
  for (const d of downloads) if (!live.has(d.id)) updateDownloadRow({ ...d, key: d.id, past: true }, { append: true });
  for (const d of [...state.downloads.values()].sort((a, b) => (a.started ?? 0) - (b.started ?? 0))) updateDownloadRow(d);
  for (const s of state.starting.values()) updateDownloadRow(s);
  emptyDownloads();
  $(".clear", page).addEventListener("click", async () => {
    await api("/api/downloads", { method: "DELETE" });
    for (const [id, d] of state.downloads) if (!["started", "progress", "paused"].includes(d.state)) state.downloads.delete(id);
    downloadsPage();
  });
}

function emptyDownloads() {
  const list = $(".dl-list", page);
  if (!list) return;
  const none = !list.querySelector(".row");
  if (none && !$(".empty", list)) list.innerHTML = `<div class="empty">Nothing downloaded${PRIVATE ? " in this window" : " yet"}</div>`;
  if (!none) $(".empty", list)?.remove();
}

function dropDownloadRow(key) {
  downloadRows.get(key)?.remove();
  downloadRows.delete(key);
  emptyDownloads();
}

function updateDownloadRow(d, { append = false } = {}) {
  const list = $(".dl-list", page);
  if (!list) return;
  let row = downloadRows.get(d.key);
  if (!row) {
    row = document.createElement("div");
    row.className = "row dl";
    row.innerHTML = `<span class="icon-big">${icon("file-down")}</span><div class="info"><a class="t"></a><span class="u"></span><div class="bar"><span></span></div></div><span class="acts"></span>`;
    $(".t", row).addEventListener("click", () => row.dl?.state === "complete" && post("/api/open", { path: row.dl.path }));
    downloadRows.set(d.key, row);
    if (append) list.append(row);
    else list.prepend(row);
    emptyDownloads();
  }
  row.dl = d;
  const going = ["started", "progress", "paused"].includes(d.state);
  const pct = d.total ? Math.min(100, Math.round((d.received / d.total) * 100)) : null;
  const ui = { canceling: "Canceling…", pausing: "Pausing…", resuming: "Resuming…" }[d.ui];
  const what = d.state === "starting" ? `Starting… · ${hostOf(d.url)}`
    : d.state === "nostart" ? "Didn't start (the server didn't answer, or it isn't a download)"
    : ui ?? (going ? `${size(d.received)}${d.total ? ` of ${size(d.total)} · ${pct}%` : ""}${d.speed && d.state !== "paused" ? ` · ${size(d.speed)}/s` : ""}${d.state === "paused" ? " · Paused" : d.state === "started" ? " · Starting…" : ""}`
      : d.state === "complete" ? `${size(d.total || d.received)} · ${hostOf(d.url)}` : d.state === "canceled" ? "Canceled" : `Failed${d.error ? `: ${d.error}` : ""}`);
  $(".t", row).textContent = d.name || d.url;
  $(".u", row).textContent = what;
  row.classList.toggle("failed", ["canceled", "interrupted", "nostart"].includes(d.state));
  row.classList.toggle("busy", d.state === "starting" || !!d.ui || (going && pct === null && d.state !== "paused"));
  const bar = $(".bar", row);
  bar.hidden = !(going || d.state === "starting");
  bar.classList.toggle("indeterminate", d.state === "starting" || (going && pct === null) || !!d.ui);
  $(".bar span", row).style.width = `${pct ?? 0}%`;
  // Its buttons: only those that change, so a click isn't lost to a redraw.
  const want = going && !d.past ? (d.job ? ["Cancel"] : [d.state === "paused" ? "Resume" : "Pause", "Cancel"]) : d.state === "complete" ? ["Show in folder"] : [];
  const acts = $(".acts", row);
  if (acts.dataset.want !== want.join("|")) {
    acts.dataset.want = want.join("|");
    acts.replaceChildren(...want.map((label) => {
      const b = document.createElement("button");
      b.textContent = label;
      b.addEventListener("click", () => {
        const dl = row.dl;
        if (label === "Show in folder") return post("/api/open", { path: dl.path, folder: true });
        controlDownload(dl, { Pause: "pause", Resume: "resume", Cancel: "cancel" }[label]);
      });
      return b;
    }));
  }
  for (const b of acts.querySelectorAll("button")) b.disabled = !!d.ui;
}

// ---------------------------------------------------------------- notices

let noticeTimer = 0;

const popupsTold = new Map(); // a site -> when a popup of its was last said to be blocked

// (`onDismiss`: gone with none of its actions chosen: closed, timed out, or another notice in its place.)
let noticeDismissed = null;
function notice(text, actions = [], { onDismiss = null } = {}) {
  const n = $("#notice");
  const was = noticeDismissed;
  noticeDismissed = onDismiss;
  was?.();
  $(".msg", n).textContent = text;
  $(".actions", n).replaceChildren(...actions.map(([label, run]) => {
    const b = document.createElement("button");
    b.textContent = label;
    b.addEventListener("click", () => ((noticeDismissed = null), run(), (n.hidden = true)));
    return b;
  }));
  n.hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(hideNotice, actions.length ? (onDismiss ? 30_000 : 12_000) : 5000);
}
function hideNotice() {
  $("#notice").hidden = true;
  const was = noticeDismissed;
  noticeDismissed = null;
  was?.();
}
$("#notice .close").addEventListener("click", hideNotice);

// ---------------------------------------------------------------- web notifications

// A site asking to show notifications (Notification.requestPermission: salir's notify.rs): Allow
// or Block, kept (the store's permissions) and every window's views told; neither (the notice
// closed): asked again next time. A private window's: blocked, unasked, as Chrome's incognito.
function askNotifications(tab, origin) {
  const answer = (allowed) => tab.view?.send({ notifications: { [origin]: allowed } });
  if (PRIVATE || state.incognito) return answer(false);
  let host = origin;
  try {
    host = new URL(origin).host;
  } catch { /* as it is */ }
  const decide = (allowed) => post("/api/notifications", { origin, allowed }).catch(() => answer(allowed));
  notice(`${host} wants to show notifications`, [["Allow", () => decide(true)], ["Block", () => decide(false)]], { onDismiss: () => answer(null) });
}
// ---------------------------------------------------------------- the shield

// The site shown left as it is (nothing blocked, none of salir's scripts in its pages), or not:
// every window told; this tab loaded again, so it takes.
async function unblock() {
  const tab = state.here, site = tab?.view ? hostOf(tab.url) : "";
  if (!site || !state.unblocked) return;
  const on = !state.unblocked.hosts.includes(site);
  await post("/api/unblocked", { host: site, on });
  unblockedChanged(on ? [...state.unblocked.hosts, site] : state.unblocked.hosts.filter((h) => h !== site));
  tab.view?.send({ reload: false });
}

// The sites left as they are, changed (this window or another): every view's salir reads them again.
function unblockedChanged(hosts) {
  state.unblocked.hosts = hosts;
  for (const t of state.tabs) t.view?.send({ unblocked: state.unblocked.file });
  updateToolbar();
}

// A decision (this window's, or another's): kept, every view told.
function notificationsDecided(d) {
  for (const [origin, allowed] of Object.entries(d)) {
    if (allowed === null) delete state.notifications[origin];
    else state.notifications[origin] = allowed;
  }
  for (const t of state.tabs) t.view?.send({ notifications: d });
  if (state.here && !state.here.view && internalOf(state.here.url) === "settings") settingsPage();
}
// One clicked on the desktop: its tab shown, its window brought forward, the page told.
function notificationClicked({ id, tab: tabId }) {
  const tab = state.tabs.find((t) => t.id === tabId);
  if (!tab) return;
  select(tab);
  post("/api/raise", { title: document.title }).catch(() => {});
  tab.view?.send({ notificationEvent: { id, type: "click" } });
}

// ---------------------------------------------------------------- bookmarks

const bookmarkOf = (url) => state.bookmarks.find((b) => !b.folder && b.url === url);
const childrenOf = (id) => state.bookmarks.filter((b) => b.parent === id).sort((a, b) => a.position - b.position);

function renderBar() {
  const bar = $("#bookmarks-bar");
  document.body.classList.toggle("no-bar", !barShown());
  const items = childrenOf(1);
  bar.replaceChildren(...items.map((b) => bookmarkButton(b)));
  bar.hidden = !items.length; // (nothing on it: no bar)
  fitBar();
}

// What doesn't fit on the bookmarks bar: in the » menu at its end.
function fitBar() {
  const bar = $("#bookmarks-bar");
  $(".overflow", bar)?.remove();
  const buttons = [...bar.querySelectorAll("button")];
  buttons.forEach((b) => b.classList.remove("gone"));
  if (!buttons.length || bar.scrollWidth <= bar.clientWidth) return;
  const more = document.createElement("button");
  more.className = "overflow";
  more.innerHTML = "»";
  more.title = "More bookmarks";
  bar.append(more);
  const limit = bar.getBoundingClientRect().right - more.offsetWidth - 8;
  const hidden = buttons.filter((b) => b.getBoundingClientRect().right > limit);
  hidden.forEach((b) => b.classList.add("gone"));
  const items = childrenOf(1).slice(buttons.length - hidden.length);
  more.addEventListener("click", (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    openMenu(r.right, r.bottom + 2, items.map((b) => b.folder
      ? { label: b.title, icon: "folder", bookmark: b, run: () => setTimeout(() => folderMenu(b.id, r.right - 220, r.bottom + 2)) }
      : { label: b.title || b.url, icon: favicon(b.url, null), bookmark: b, run: () => go(b.url) }), { right: true });
  });
}

function bookmarkButton(b) {
  const el = document.createElement("button");
  el.dataset.id = String(b.id);
  el.addEventListener("pointerdown", (e) => dragBookmark(b, el, e));
  if (b.folder) {
    el.className = "folder";
    el.innerHTML = `${icon("folder")}<span>${esc(b.title)}</span>`;
    el.addEventListener("click", (e) => {
      if (dragged()) return;
      const r = e.currentTarget.getBoundingClientRect();
      folderMenu(b.id, r.left, r.bottom + 2);
    });
  } else {
    el.append(favicon(b.url, null));
    if (b.title) el.insertAdjacentHTML("beforeend", `<span>${esc(b.title)}</span>`); // (none: the icon alone, as Brave shows it)
    el.title = `${b.title}\n${b.url}`;
    el.addEventListener("click", (e) => !dragged() && (e.ctrlKey ? newTab(b.url, { background: true }) : go(b.url)));
    el.addEventListener("auxclick", (e) => e.button === 1 && newTab(b.url, { background: true }));
  }
  el.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    openMenu(e.clientX, e.clientY, [
      !b.folder && { label: "Open in new tab", run: () => newTab(b.url, { background: true }) },
      !b.folder && { label: "Open in new window", run: () => post("/api/window", { url: b.url }) },
      { label: "Edit…", run: () => openInternal("bookmarks", b.parent) },
      { label: "Delete", run: () => deleteBookmark(b.id) },
    ].filter(Boolean));
  });
  return el;
}

// ---------------------------------------------------------------- bookmarks dragged

// A bookmark dragged: one on the bar along it, or one from a dropdown (a folder's, the bar's »)
// onto it. A copy of it floats under the pointer; its place on the bar an empty slot the others
// slide around (from where the pointer is among their middles, as laid out without it); over a
// folder's middle, into that folder. Let go over the bar: there (the server: parent, before); else
// where it was. The click that ends a drag isn't one.
let dragEnded = 0;
const dragged = () => Date.now() - dragEnded < 300;

function dragBookmark(b, el, e, { fromMenu = false } = {}) {
  if (e.button !== 0) return;
  const bar = $("#bookmarks-bar");
  const startX = e.clientX, startY = e.clientY;
  let ghost = null, slot = null, into = null, grab = [0, 0], overBar = false;
  const items = () => [...bar.children].filter((c) => c !== slot && c.dataset.id && !c.classList.contains("gone"));
  const begin = () => {
    const r = el.getBoundingClientRect();
    grab = [Math.min(startX - r.left, 40), startY - r.top];
    ghost = bookmarkButton(b);
    ghost.className += " bm-ghost";
    document.body.append(ghost);
    if (fromMenu) {
      menu.style.visibility = "hidden"; // (its item kept, the pointer's with it)
      slot = bookmarkButton(b);
    } else slot = el;
    slot.classList.add("bm-slot");
    overlay(true); // (the web views not to take the pointer meanwhile)
    try {
      el.setPointerCapture(e.pointerId);
    } catch { /* not a real pointer's */ }
  };
  const move = (ev) => {
    if (!ghost && Math.hypot(ev.clientX - startX, ev.clientY - startY) < 6) return;
    if (!ghost) begin();
    Object.assign(ghost.style, { left: `${ev.clientX - grab[0]}px`, top: `${ev.clientY - grab[1]}px` });
    const r = bar.getBoundingClientRect();
    overBar = !bar.hidden && ev.clientY >= r.top - 12 && ev.clientY <= r.bottom + 12 && ev.clientX >= r.left && ev.clientX <= r.right;
    into?.classList.remove("bm-into");
    into = null;
    if (!overBar) {
      if (fromMenu && slot.parentNode) slot.remove();
      return;
    }
    const px = ev.clientX - r.left + bar.scrollLeft;
    const others = items(), inBar = slot.parentNode === bar, room = inBar ? slot.offsetWidth + (parseFloat(getComputedStyle(bar).columnGap) || 0) : 0;
    const shift = (c) => (inBar && [...bar.children].indexOf(c) > [...bar.children].indexOf(slot) ? room : 0);
    // (Over a folder's middle half: into it.)
    const folder = others.find((c) => c.classList.contains("folder") && Number(c.dataset.id) !== b.id
      && px > c.offsetLeft - shift(c) + c.offsetWidth * 0.25 && px < c.offsetLeft - shift(c) + c.offsetWidth * 0.75);
    if (folder) return void (into = folder).classList.add("bm-into");
    let to = 0;
    others.forEach((c, i) => {
      if (px > c.offsetLeft + c.offsetWidth / 2 - shift(c)) to = i + 1;
    });
    const next = others[to] ?? null;
    if (inBar && slot.nextElementSibling === (next ?? bar.querySelector(".overflow")) && [...bar.children].indexOf(slot) <= [...bar.children].indexOf(next ?? slot)) return;
    const before = new Map(others.map((c) => [c, c.offsetLeft]));
    bar.insertBefore(slot, next ?? bar.querySelector(".overflow") ?? null);
    for (const c of others) {
      const dx = before.get(c) - c.offsetLeft;
      if (dx) c.animate([{ transform: `translateX(${dx}px)` }, { transform: "none" }], { duration: 150, easing: "ease-out" });
    }
  };
  const up = async () => {
    removeEventListener("pointermove", move, true);
    removeEventListener("pointerup", up, true);
    if (!ghost) return;
    dragEnded = Date.now();
    ghost.remove();
    overlay(false);
    if (fromMenu) {
      menu.style.visibility = "";
      closeMenu();
    }
    const target = into ? { parent: Number(into.dataset.id) } : overBar && slot.parentNode === bar
      ? { parent: 1, before: Number(slot.nextElementSibling?.dataset.id) || null } : null;
    into?.classList.remove("bm-into");
    slot.classList.remove("bm-slot");
    if (target) {
      try {
        ({ bookmarks: state.bookmarks } = await post(`/api/bookmarks?id=${b.id}`, target, "PUT"));
      } catch (err) {
        notice(`It couldn't be moved: ${err.message}`);
      }
    }
    renderBar();
  };
  addEventListener("pointermove", move, true);
  addEventListener("pointerup", up, true);
}

function folderMenu(id, x, y) {
  const items = childrenOf(id).map((b) => b.folder
    ? { label: b.title, icon: "folder", bookmark: b, run: () => setTimeout(() => folderMenu(b.id, x + 20, y + 20)) }
    : { label: b.title || b.url, icon: favicon(b.url, null), bookmark: b, run: () => go(b.url) });
  openMenu(x, y, items.length ? items : [{ label: "(empty)", disabled: true }]);
}

async function bookmarkPage() {
  const tab = state.here;
  if (!tab?.view) return;
  let bm = bookmarkOf(tab.url);
  if (!bm) {
    const { id, bookmarks } = await post("/api/bookmarks", { parent: 1, title: tab.title || hostOf(tab.url), url: tab.url });
    state.bookmarks = bookmarks;
    bm = bookmarks.find((b) => b.id === id);
    renderBar();
    updateToolbar();
  }
  // Its name and folder, to change (or it removed).
  const r = $("#btn-star").getBoundingClientRect();
  const form = document.createElement("div");
  form.style.cssText = "display:grid;gap:8px;padding:8px 8px 4px;width:320px";
  const folders = state.bookmarks.filter((b) => b.folder);
  form.innerHTML = `<div class="heading">Bookmark</div><input class="n" type="text" value="${esc(bm.title)}"><select class="f">${folders.map((f) => `<option value="${f.id}" ${f.id === bm.parent ? "selected" : ""}>${esc(f.title)}</option>`).join("")}</select><div style="display:flex;gap:6px;justify-content:flex-end"><button class="rm">Remove</button><button class="primary ok">Done</button></div>`;
  openMenu(r.right, r.bottom + 4, [{ element: form }], { right: true });
  const name = $(".n", form);
  name.focus();
  name.select();
  const done = async () => {
    const { bookmarks } = await post(`/api/bookmarks?id=${bm.id}`, { title: name.value, parent: Number($(".f", form).value) }, "PUT");
    state.bookmarks = bookmarks;
    closeMenu();
    renderBar();
    updateToolbar();
    keyboardToView(tab);
  };
  name.addEventListener("keydown", (e) => e.key === "Enter" && done());
  $(".ok", form).addEventListener("click", done);
  $(".rm", form).addEventListener("click", async () => {
    await deleteBookmark(bm.id);
    closeMenu();
  });
}

async function deleteBookmark(id) {
  const { bookmarks } = await api(`/api/bookmarks?id=${id}`, { method: "DELETE" });
  state.bookmarks = bookmarks;
  renderBar();
  updateToolbar();
  if (internalOf(state.here?.url) === "bookmarks") renderPage(state.here);
}

// The bookmarks bar: always, on a new tab only, or never (settings: bookmarksBar; true and
// false, as it was once kept: always, never).
const barMode = () => ({ true: "always", false: "never" })[state.settings.bookmarksBar] ?? state.settings.bookmarksBar ?? "always";
const barShown = () => barMode() === "always" || (barMode() === "newtab" && internalOf(state.here?.url ?? "") === "newtab");

// Ctrl+Shift+B: shown always, or never.
function toggleBar() {
  state.settings.bookmarksBar = barMode() === "always" ? "never" : "always";
  put("/api/settings", { bookmarksBar: state.settings.bookmarksBar });
  renderBar();
}

// ---------------------------------------------------------------- the browser's own pages

/** One of the browser's pages: in this tab if it's a new tab's, else in a tab of its own (that one again if it's open). */
function openInternal(name, arg = null) {
  const url = INTERNAL[name];
  const open = state.tabs.find((t) => t.url === url && !t.view);
  const tab = open ?? newTab(url, { background: true });
  tab.url = url;
  tab.title = "";
  tab.arg = arg;
  updateTabElement(tab);
  renderTabs();
  select(tab, { focusPage: false }); // (which draws it: show())
  keyboardToPage();
}

// ---------------------------------------------------------------- downloads, through phil

// A download (or a magnet: link: a torrent) handed to phil's download manager (panda-dl: HTTP and
// BitTorrent; in phil's Transfers, phil's folder bar), into ~/Downloads (the Settings' folder); if it
// can't take it, downloaded here as before (a torrent: said so).
async function handOff(tab, { url, name }) {
  const torrent = /^magnet:/i.test(url) || /\.torrent(\?|#|$)/i.test(url);
  // (A private window's: downloaded here, in its profile (its cookies, nothing of it in phil's
  // Transfers); a magnet: link only phil can take.)
  if ((PRIVATE || state.incognito) && !/^magnet:/i.test(url)) return void tab.view?.send({ download: url });
  try {
    const res = await fetch("/engine/embed/phil/api/download", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "add", uri: url, dir: state.downloadsDir }) });
    if (!res.ok) throw new Error((await res.text().catch(() => "")) || `${res.status}`); // (phil's: the reason, as text)
    notice(`${torrent ? "The torrent" : `“${name || hostOf(url) || "The download"}”`} is downloading in phil (its Transfers)`);
  } catch (err) {
    console.warn(`browser: phil's download manager didn't take ${url}: ${err.message}`);
    if (/^magnet:/i.test(url)) return notice(`phil couldn't take the torrent: ${err.message}`);
    tab.view?.send({ download: url }); // (here, then: as any download)
  }
}

// ---------------------------------------------------------------- phil's music, in the toolbar

// What phil's music player plays (musicview's, in the engine every phil app runs in): the new tab's card.
const MUSIC = "/engine/embed/musicview/api";
const musicListeners = new Set(); // (each told the player's state as it changes)
let musicNow = null;
const musicCmd = (cmd, more = {}) => fetch(`${MUSIC}/player`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cmd, ...more }) }).then((r) => r.json()).then(musicChanged).catch(() => {});
function musicChanged(p) {
  if (p && !p.queue) p.queue = musicNow?.queue ?? []; // (told only when it's another: the one it has)
  musicNow = p;
  for (const f of musicListeners) f(p);
}
function music() {
  fetch(`${MUSIC}/player`).then((r) => r.json()).then(musicChanged).catch(() => {});
  new EventSource(`${MUSIC}/events`).addEventListener("player", (e) => musicChanged(JSON.parse(e.data)));
}

// ---------------------------------------------------------------- the session

// This window's tabs kept (not a private window's), to be opened again when the browser's started
// next if it's the last closed (server.js: restore).
// This window's tabs, as Exit and Restart send them (a private one's: none).
function ownSession() {
  if (PRIVATE || state.incognito) return {};
  return { window: WINDOW_ID, tabs: state.tabs.map((t) => ({ url: t.url, title: t.title })), here: Math.max(0, state.tabs.indexOf(state.here)), ai: state.ai };
}

function keepSession() {
  if (PRIVATE || state.incognito) return;
  // (Its tabs as they change; its AI page's, megabytes of it, only when that has: it was all made
  // into text every 2 s to see whether it had, and all sent again for a tab's new title.)
  let told = "", toldAi = null;
  setInterval(() => {
    const tabs = state.tabs.map((t) => ({ url: t.url, title: t.title }));
    const json = JSON.stringify([tabs, state.tabs.indexOf(state.here)]);
    const ai = state.ai, aiNow = ai && [ai.model, ai.open, ai.context, JSON.stringify(ai.options ?? null)];
    const aiSame = !!toldAi === !!aiNow && (!aiNow || aiNow.every((v, i) => v === toldAi[i]));
    if (json === told && aiSame) return;
    const was = [told, toldAi];
    told = json;
    toldAi = aiNow;
    post("/api/session", { window: WINDOW_ID, tabs, here: Math.max(0, state.tabs.indexOf(state.here)), ...(aiSame ? {} : { ai: state.ai }) }).catch(() => ([told, toldAi] = was));
  }, 2000);
}

// ---------------------------------------------------------------- the playlist

// A YouTube video's id, if `url` is one's page (as playlist.js has it).
function youtubeVideo(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const host = u.hostname.replace(/^(www|m|music)\./, "");
  const id = (s) => (/^[\w-]{11}$/.test(s ?? "") ? s : null);
  if (host === "youtu.be") return id(u.pathname.slice(1));
  if (host !== "youtube.com" && host !== "youtube-nocookie.com") return null;
  if (u.pathname === "/watch") return id(u.searchParams.get("v"));
  return id(/^\/(shorts|live|embed|v)\/([^/?#]+)/.exec(u.pathname)?.[2]);
}

// A YouTube video added to today's playlist; the playlist's tab opened behind this one if it isn't
// open, and lit up (the accent's, fading to what it was): it's there.
async function addToPlaylist(url) {
  try {
    await post("/api/playlist", { url });
  } catch (err) {
    return notice(`It couldn't be added to the playlist: ${err.message}`);
  }
  const b = $('#page-buttons [data-page="playlist"]');
  const accent = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim();
  b.getAnimations().forEach((a) => a.cancel());
  b.animate([{ backgroundColor: accent, color: "#fff" }, {}], { duration: 1600, easing: "ease-out" });
}

const dayLabel = (day) => {
  const d = new Date(`${day}T12:00:00`), ago = Math.round((new Date().setHours(12, 0, 0, 0) - d) / 86_400_000);
  return ago === 0 ? "Today" : ago === 1 ? "Yesterday" : d.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long", year: "numeric" });
};
const clock = (s) => {
  if (!Number.isFinite(s) || s <= 0) return "";
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
};
const viewsText = (n) => (Number.isFinite(Number(n)) && n !== null ? `${new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 }).format(Number(n))} views` : "");
// "20261120": "6 days ago", as YouTube says it.
const agoText = (ymd) => {
  const m = /^(\d{4})(\d{2})(\d{2})$/.exec(ymd ?? "");
  if (!m) return "";
  const days = Math.floor((Date.now() - new Date(`${m[1]}-${m[2]}-${m[3]}T12:00:00`)) / 86_400_000);
  const [n, unit] = days < 1 ? [0, ""] : days < 7 ? [days, "day"] : days < 31 ? [Math.floor(days / 7), "week"] : days < 365 ? [Math.floor(days / 30), "month"] : [Math.floor(days / 365), "year"];
  return n ? `${n} ${unit}${n > 1 ? "s" : ""} ago` : "today";
};

// The playlist: a day's videos, the newest added first (the latest day's at first, older days a
// page each; or those searched for, any day's): a video clicked opens on YouTube, in the playlist
// kept there ("Watch", yours, private, newest first too: youtube.js), at its place: YouTube's next
// the one after it here. Watched or not: each card's checkbox (and a video's page visited).
// The browser's pages kept as they're left (their own section each, not the shared one).
const OWN_PAGES = new Set(["playlist", "ai"]);

function playlistSection(tab) {
  if (!tab.page) {
    tab.page = document.createElement("section");
    tab.page.className = "page-own";
    tab.page.hidden = true;
    mainPage.after(tab.page);
  }
  return tab.page;
}

async function playlistPage(tab) {
  const page = playlistSection(tab);
  if (!$(".playlist-page", page)) {
    page.innerHTML = `<div class="playlist-page"><div class="bp playlist"><h1>Playlist <span class="grow"></span>
        <button class="newer" title="The day after">${icon("arrow-left")}</button><select class="days"></select>
        <button class="older" title="The day before">${icon("arrow-right")}</button></h1>
      <input class="search" type="search" placeholder="Search the playlist (title, channel)" spellcheck="false">
      <div class="youtube-status"></div><div class="heading"></div><div class="grid"></div>
      <p class="hint empty" hidden>Nothing here yet. Middle-click a YouTube video (or right-click it: Add to the playlist) and it's added to today's.</p></div></div>`;
    const go = (d) => d && ((tab.playlistDay = d), (tab.playlistQuery = ""), ($(".search", page).value = ""), playlistPage(tab));
    $(".newer", page).addEventListener("click", () => go(tab.playlistNewer));
    $(".older", page).addEventListener("click", () => go(tab.playlistOlder));
    $(".days", page).addEventListener("change", (e) => go(e.target.value));
    setTimeout(() => syncYouTube(), 0); // (as it's first shown: kept in step on YouTube)
    let typing = 0;
    $(".search", page).addEventListener("input", (e) => {
      clearTimeout(typing);
      typing = setTimeout(() => ((tab.playlistQuery = e.target.value.trim()), playlistPage(tab)), 200);
    });
  }
  const q = tab.playlistQuery;
  const asked = q ? `?q=${encodeURIComponent(q)}` : tab.playlistDay ? `?day=${encodeURIComponent(tab.playlistDay)}` : "";
  let unreachable = null;
  const { days, day, videos } = await api(`/api/playlist${asked}`).catch((err) => ((unreachable = err), { days: [], day: "", videos: [] }));
  if (tab.page !== page || internalOf(tab.url) !== "playlist" || (tab.playlistQuery ?? "") !== (q ?? "")) return;
  Object.assign(tab, { playlistVideos: videos, playlistDays: days, playlistShown: day });
  const at = days.findIndex((d) => d.day === day);
  tab.playlistNewer = at > 0 ? days[at - 1].day : null;
  tab.playlistOlder = at >= 0 ? days[at + 1]?.day ?? null : null;
  $(".newer", page).disabled = !tab.playlistNewer || !!q;
  $(".older", page).disabled = !tab.playlistOlder || !!q;
  const select = $(".days", page);
  const options = days.map((d) => `<option value="${esc(d.day)}">${esc(dayLabel(d.day))} (${d.count})</option>`).join("");
  if (select.dataset.options !== options) (select.innerHTML = options), (select.dataset.options = options);
  select.value = day ?? "";
  select.disabled = !days.length || !!q;
  const watched = videos.filter((v) => v.watched).length;
  $(".heading", page).textContent = q ? `${videos.length} found for “${q}”`
    : videos.length ? `${dayLabel(day)} · ${videos.length} video${videos.length > 1 ? "s" : ""}${watched ? `, ${watched} watched` : ""}` : "";
  $(".empty", page).hidden = videos.length > 0 || !!q;
  // (Its cards, each its video's: changed where they've changed, in its order.)
  const grid = $(".grid", page), cards = new Map([...grid.children].map((c) => [c.dataset.video, c]));
  for (const v of videos) {
    const card = cards.get(v.video) ?? videoCard(tab, { play: (v) => startPlayer(tab, v.video) });
    cards.delete(v.video);
    fillCard(card, v);
    grid.append(card);
  }
  for (const c of cards.values()) c.remove();
  youtubeStatus(tab);
  if (unreachable) {
    $(".empty", page).hidden = true;
    $(".heading", page).textContent = `The playlist couldn't be read: ${unreachable.message || unreachable.name} (it's tried again as it's shown).`;
  }
}

// The playlist on YouTube's page: `video` playing in it (at its place), or (none) the list itself.
const youtubeWatch = (video) => {
  const list = state.youtube?.list;
  if (!video) return list ? `https://www.youtube.com/playlist?list=${list}` : "https://www.youtube.com/";
  return `https://www.youtube.com/watch?v=${encodeURIComponent(video)}${list && state.youtube?.on?.has(video) ? `&list=${list}` : ""}`;
};

// `video` opened on YouTube, in the playlist there at its place: in the tab playing that playlist
// (reused), else a new one beside the playlist's.
function startPlayer(tab, video) {
  const url = youtubeWatch(video), list = state.youtube?.list;
  const open = list && state.tabs.find((t) => t.view && t.url?.includes(`list=${list}`));
  if (open) (open.view.send({ go: url }), select(open));
  else newTab(url, { after: tab });
}

// ---------------------------------------------------------------- the playlist on YouTube

// Kept in step with phil's (each window's, one at a time: the server's claim), in a youtube.com page
// of this window's (the playlist's own, or a tab's, loaded): what's to add and take away there.
state.youtube = { list: null, on: new Set(), error: null, busy: false };
let youtubeSyncing = false, youtubeAgain = false, youtubeFailed = 0;
// (`fresh`: something's changed since it last failed (a video added, a YouTube page loaded):
// tried again at once; else not for a minute after it failed.)
async function syncYouTube(fresh = false) {
  if (!keepsPlaylist() || (!fresh && Date.now() - youtubeFailed < 60_000)) return;
  if (youtubeSyncing) return void (youtubeAgain = true);
  const pages = state.tabs.filter((t) => t.view && !t.loading && hostOf(t.url) === "www.youtube.com");
  const p = await api(`/api/playlist/youtube?claim=${pages.length ? WINDOW_ID : ""}`).catch(() => null);
  if (!p) return;
  noteYouTube(p);
  const work = p.add.length || p.remove.length || (p.list && !p.ordered);
  if (p.busy || !pages.length || !work) {
    if (pages.length && !p.busy) post("/api/playlist/youtube", { release: true }).catch(() => {}); // (the claim given back)
    return;
  }
  youtubeSyncing = true;
  state.youtube.busy = p.add.length + p.remove.length;
  for (const t of state.tabs) if (t.page && internalOf(t.url) === "playlist") youtubeStatus(t);
  let out;
  try {
    const r = await cdp(pages[0].view, "Runtime.evaluate", { expression: youtubeSyncExpression(p), awaitPromise: true, returnByValue: true }, 120_000);
    out = r.result?.result?.value ?? { error: r.result?.exceptionDetails?.exception?.description?.split("\n")[0] ?? "no answer" };
  } catch (err) {
    out = { error: err.message };
  }
  youtubeSyncing = false;
  state.youtube.busy = false;
  youtubeFailed = out.error || out.missing ? Date.now() : 0;
  await post("/api/playlist/youtube", { list: out.list ?? p.list, added: out.added ?? [], removed: out.removed ?? [], ordered: out.ordered, missing: !!out.missing, error: out.error ?? null }).catch(() => {});
  if (youtubeAgain && !out.error) (youtubeAgain = false), setTimeout(() => syncYouTube(true), 500);
  else if (out.missing) setTimeout(() => syncYouTube(true), 500); // (its list gone: a new one, once)
}
// What's known of it (its id, what's on it, how it went), the playlist pages told.
async function noteYouTube(p) {
  state.youtube.list = p.list;
  state.youtube.error = p.error;
  const all = (await api("/api/playlist/youtube").catch(() => null)) ?? p;
  state.youtube.pending = all.add.length + (all.list && !all.ordered ? 1 : 0); // (to add, or to put in order)
  state.youtube.on = new Set((state.tabs.flatMap((t) => t.playlistVideos ?? [])).filter((v) => v.youtube).map((v) => v.video));
  for (const t of state.tabs) if (t.page && internalOf(t.url) === "playlist") youtubeStatus(t);
}
function youtubeStatus(tab) {
  const el = tab.page && $(".youtube-status", tab.page);
  if (!el) return;
  for (const v of tab.playlistVideos ?? []) if (v.youtube) state.youtube.on.add(v.video);
  // (Said only when it's failed: why.)
  const y = state.youtube;
  el.textContent = y.error && !y.busy ? `The playlist on YouTube: ${y.error}` : "";
  el.classList.toggle("bad", !!y.error && !y.busy);
}

// A DevTools call to a web view (salir's cdp, with an id): its answer.
let cdpNext = 1;
const cdpWaiting = new Map();
function cdp(view, method, params = {}, timeout = 15_000) {
  const id = cdpNext++;
  return new Promise((resolve, reject) => {
    cdpWaiting.set(id, resolve);
    view.send({ cdp: { method, params, id } });
    setTimeout(() => cdpWaiting.delete(id) && reject(new Error(`no answer (${method})`)), timeout);
  });
}
function cdpAnswered(a) {
  const resolve = cdpWaiting.get(a.id);
  if (resolve) cdpWaiting.delete(a.id), resolve(a);
}

// A playlist's video, as YouTube lists it (thumbnail, length, title, channel, views, how long
// ago; its check: watched): clicked, play(v); Ctrl or the middle button: in a tab behind; its ×:
// it's removed. (Its content: fillCard's, as its video changes.)
function videoCard(tab, { play }) {
  const card = document.createElement("div"); // (not a link: its checkbox's clicks its own)
  card.className = "video";
  card.tabIndex = 0;
  card.innerHTML = `<span class="thumb"><img loading="lazy" alt=""><span class="len" hidden></span></span>
    <span class="meta"><span class="t"></span><span class="ch"></span><span class="st"></span></span>
    <button class="icon check" title="Not watched (click: watched)">${icon("check")}</button>
    <button class="icon x" title="Remove it from the playlist">${icon("x")}</button>`;
  card.addEventListener("click", (e) => {
    e.preventDefault();
    if (e.target.closest(".x, .check")) return;
    if (e.ctrlKey || e.metaKey) newTab(card.v.url, { background: true, after: tab });
    else play(card.v);
  });
  card.addEventListener("auxclick", (e) => e.button === 1 && (e.preventDefault(), newTab(card.v.url, { background: true, after: tab })));
  $(".check", card).addEventListener("click", () => post("/api/playlist/watched", { video: card.v.video, watched: !card.v.watched }).catch(() => {}));
  $(".x", card).addEventListener("click", async (e) => {
    e.preventDefault();
    await api(`/api/playlist?day=${encodeURIComponent(card.v.day)}&video=${encodeURIComponent(card.v.video)}`, { method: "DELETE" }).catch(() => {});
  });
  return card;
}
function fillCard(card, v) {
  card.v = v;
  card.dataset.video = v.video;
  card.title = v.title || v.url;
  card.classList.toggle("watched", !!v.watched);
  const img = $("img", card), src = `https://i.ytimg.com/vi/${encodeURIComponent(v.video)}/mqdefault.jpg`;
  if (img.getAttribute("src") !== src) img.src = src;
  const len = clock(Number(v.duration));
  $(".len", card).textContent = len;
  $(".len", card).hidden = !len;

  $(".t", card).textContent = v.title || "…";
  $(".ch", card).textContent = v.channel || "";
  $(".st", card).textContent = [viewsText(v.views), agoText(v.published)].filter(Boolean).join(" · ");
  $(".check", card).title = v.watched ? "Watched (click: not)" : "Not watched (click: watched)";
}


// Whether this window keeps a playlist (not a private window's, not an incognito engine's: there a
// YouTube video middle-clicked opens as any link does).
const keepsPlaylist = () => !PRIVATE && !state.incognito;

// A button that does what can't be undone (Delete) once it's clicked again: its first click asks,
// on it ("Delete for good?"), for 4 s. (confirm() doesn't do here: this window's pages are drawn
// by salir, which has no dialog of its own for them: it answers No, unseen.)
function confirmButton(button, run, ask = "Delete for good?") {
  const label = button.textContent;
  let timer = 0;
  button.addEventListener("click", (e) => {
    e.preventDefault();
    if (!button.classList.contains("confirming")) {
      button.classList.add("confirming");
      button.textContent = ask;
      timer = setTimeout(() => (button.classList.remove("confirming"), (button.textContent = label)), 4000);
      return;
    }
    clearTimeout(timer);
    button.classList.remove("confirming");
    button.textContent = label;
    run();
  });
}

// The Settings page's version: phil's and salir's, running and installed; an update installed (not
// running yet: an engine keeps its salir, and itself, till it's restarted), Restart to update
// (every window's tabs kept, opened again).
// Settings' Advanced: the engine's (engine-settings.js), for salir as it next starts; Restart now,
// once one's changed (the engine can restart: not a standalone one).
async function advancedSettings() {
  const box = page;
  const [now, v] = await Promise.all([api("/api/engine-settings").catch(() => null), api("/api/version").catch(() => null)]);
  if (!now || !$(".webgpu", box)) return;
  const webgpu = $(".webgpu", box), flags = $(".flags", box), shared = $(".shared", box);
  webgpu.checked = now.webgpu;
  flags.value = now.chromiumFlags;
  shared.checked = now.sharedTextures;
  for (const el of [webgpu, flags, shared]) el.disabled = false;
  const changed = async (changes) => {
    await post("/api/engine-settings", changes, "PUT").catch((err) => notice(`It couldn't be saved: ${err.message}`));
    for (const el of box.querySelectorAll(".restart-row")) el.hidden = false;
    $(".restart-now", box).hidden = !v?.canRestart;
    if (!v?.canRestart) $(".desc.restart-row", box).textContent = "Changed: applied when phil is started again";
  };
  webgpu.addEventListener("change", () => changed({ webgpu: webgpu.checked }));
  flags.addEventListener("change", () => changed({ chromiumFlags: flags.value }));
  shared.addEventListener("change", () => changed({ sharedTextures: shared.checked }));
  $(".restart-now", box).addEventListener("click", (e) => {
    e.currentTarget.disabled = true;
    e.currentTarget.textContent = "Restarting…";
    post("/api/restart", ownSession()).catch((err) => notice(`It couldn't restart: ${err.message}`));
  });
}

async function versionRow() {
  const v = await api("/api/version").catch(() => null);
  const box = $(".settings", page);
  if (!v || !box || $(".version-row", box)) return;
  const when = (iso) => (iso ? new Date(iso).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "");
  const salirBuild = (dir) => (dir ? dir.replace(/^(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)(\d\d).*/, "$1-$2-$3 $4:$5") : "?");
  const phil = `phil ${v.phil.commit ?? "?"}${v.phil.dirty ? " (with changes)" : ""}${v.phil.built ? `, built ${when(v.phil.built)}` : " (from its source)"}`;
  const salir = `salir built ${salirBuild(v.salir.running)}${v.salir.newer ? ` (${salirBuild(v.salir.installed)} installed)` : ""}`;
  const outdated = v.phil.newer || v.salir.newer;
  const row = document.createElement("div");
  row.className = "version-row";
  row.style.display = "contents";
  row.innerHTML = `<span class="name">Version</span><span class="desc"></span><span class="ctl">${outdated && v.canRestart ? `<button class="restart">Restart to update</button>` : ""}</span>`;
  $(".desc", row).textContent = `${phil} · ${salir}${outdated ? " · a newer one's installed, not running yet" : ""}`;
  $(".restart", row)?.addEventListener("click", (e) => {
    e.currentTarget.disabled = true;
    e.currentTarget.textContent = "Restarting…";
    post("/api/restart", ownSession()).catch((err) => notice(`It couldn't restart: ${err.message}`));
  });
  box.insertBefore(row, $(".hint.wide", box));
}

// ---------------------------------------------------------------- AI

// An AI page (Ollama's models, here): the context, a text of its own, edited as you like; below
// it, what to say (Enter: said, on a line of its own after "> "; nothing: the model just goes on
// from the context, as it's been edited). The model's words streamed in as they come; Stop. The
// model and the context the window's: kept with its tabs (a saved session's too), not a private
// window's.
// The context as a conversation, for the model: lines beginning "> " yours, the rest between them
// its answers; before anything of yours, what it's told first. (Its last its own: it goes on with it.)
function aiMessages(text) {
  const out = [];
  let role = null, lines = [];
  const flush = (last = false) => {
    const joined = lines.join("\n"), content = last && role === "assistant" ? joined.replace(/^\s+/, "") : joined.trim(); // (the last's end as it is: it's gone on from)
    if (role && content) out.push({ role, content });
    lines = [];
  };
  for (const line of text.split("\n")) {
    const mine = /^> ?/.test(line);
    const r = mine ? "user" : line.trim() ? "assistant" : role ?? "assistant"; // (a blank line: with what it's in)
    if (r !== role) (flush(), (role = r));
    lines.push(mine ? line.replace(/^> ?/, "") : line);
  }
  flush(true);
  if (out[0]?.role === "assistant") out[0].role = "system";
  return out;
}

async function aiPage(tab) {
  const page = playlistSection(tab);
  if ($(".ai-page", page)) return;
  page.innerHTML = `<div class="bp ai-page"><h1>AI <span class="grow"></span><select class="model" title="The model (Ollama's)"></select>
      <button class="stop" hidden>Stop</button><button class="unload" hidden title="Ollama's loaded models unloaded: their GPU memory freed">Unload</button></h1>
    <div class="ai-opts">
      <label title="Chat: lines beginning “> ” yours, the text between them its answers, sent as a conversation (the model's own format). Raw: the text as it is, the model going on from it">Mode
        <select class="o-mode"><option value="chat">Chat</option><option value="raw">Raw</option></select></label>
      <label title="The model thinks first (its thinking shown below, not in the context); a model that can"><input type="checkbox" class="o-think"> Thinking</label>
      <label title="Put in the context before what you say (\\n: a new line, \\t: a tab)">Prefix <input class="o-prefix" spellcheck="false"></label>
      <label title="Put in the context after what you say, before the model writes (\\n: a new line, \\t: a tab)">Suffix <input class="o-suffix" spellcheck="false"></label>
      <label title="How random (empty: the model's own)">Temperature <input class="o-temp" type="number" step="0.1" min="0" max="2"></label>
      <label title="How much of the context it reads, in tokens (empty: the model's own)">Context <input class="o-ctx" type="number" step="1024" min="512"></label>
      <label title="The text's font (the context's, what you say); empty: monospace">Font <select class="o-font"><option value="">Monospace</option><option value="sans-serif">Sans-serif</option><option value="serif">Serif</option></select></label>
      <label title="The text's size, px">Size <input class="o-size" type="number" step="1" min="8" max="40" placeholder="14"></label>
    </div>
    <textarea class="ctx" spellcheck="false" placeholder="The context: what the model goes on from. Edit it as you like."></textarea>
    <details class="ai-think" hidden><summary>Its thinking</summary><pre></pre></details>
    <div class="ai-say"><textarea class="say" rows="2" placeholder="Say something (Enter; Shift+Enter: a new line); nothing: the model goes on" spellcheck="true"></textarea><button class="send primary">Send</button></div>
    <div class="ai-said"></div></div>`;
  const ctx = $(".ctx", page), say = $(".say", page), sel = $(".model", page), stop = $(".stop", page), said = $(".ai-said", page);
  // (Its options: the window's, kept with it.)
  const o = (state.ai.options ??= {});
  o.mode ??= "chat";
  o.think ??= false;
  o.prefix ??= "\\n";
  o.suffix ??= "\\n";
  const opt = (sel, key, read, write) => {
    const el = $(sel, page);
    write(el, o[key]);
    el.addEventListener("change", () => (o[key] = read(el)));
  };
  opt(".o-mode", "mode", (el) => el.value, (el, v) => (el.value = v));
  opt(".o-think", "think", (el) => el.checked, (el, v) => (el.checked = !!v));
  opt(".o-prefix", "prefix", (el) => el.value, (el, v) => (el.value = v ?? ""));
  opt(".o-suffix", "suffix", (el) => el.value, (el, v) => (el.value = v ?? ""));
  opt(".o-temp", "temperature", (el) => (el.value === "" ? null : Number(el.value)), (el, v) => (el.value = v ?? ""));
  opt(".o-ctx", "numCtx", (el) => (el.value === "" ? null : Number(el.value)), (el, v) => (el.value = v ?? ""));
  // (Its text's font and size: the context's and what you say's, as they're changed.)
  const font = () => {
    for (const el of [ctx, say]) {
      el.style.fontFamily = !o.font ? "" : /^(sans-serif|serif)$/.test(o.font) ? o.font : `"${o.font.replace(/"/g, "")}", monospace`;
      el.style.fontSize = o.fontSize ? `${o.fontSize}px` : "";
    }
  };
  opt(".o-font", "font", (el) => el.value, (el, v) => (el.value = v ?? ""));
  opt(".o-size", "fontSize", (el) => (el.value === "" ? null : Number(el.value)), (el, v) => (el.value = v ?? ""));
  $(".o-size", page).addEventListener("input", () => $(".o-size", page).dispatchEvent(new Event("change")));
  for (const c of [".o-font", ".o-size"]) $(c, page).addEventListener("change", font);
  font();
  // (The desktop's fonts, each shown in itself.)
  api("/api/fonts").then(({ fonts = [] }) => {
    const box = $(".o-font", page);
    for (const f of fonts) box.append(Object.assign(document.createElement("option"), { value: f, textContent: f, style: `font-family: "${f.replace(/"/g, "")}"` }));
    box.value = o.font ?? "";
    if (box.value !== (o.font ?? "")) box.value = ""; // (one no longer installed)
  }).catch(() => {});
  const think = $(".ai-think", page), thought = $(".ai-think pre", page);
  // (The window's: kept with its tabs (keepSession), a private window's or incognito's nowhere.)
  state.ai.open = true;
  ctx.value = state.ai.context ?? "";
  const keep = () => (state.ai.context = ctx.value);
  ctx.addEventListener("input", keep);
  sel.addEventListener("change", () => {
    state.ai.model = sel.value;
    if (!PRIVATE && !state.incognito) put("/api/settings", { aiModel: (state.settings.aiModel = sel.value) }).catch(() => {}); // (the next window's too)
  });
  if (PRIVATE || state.incognito) said.textContent = "Private: nothing of it kept.";
  const { models = [], error } = await api("/api/ai/models").catch((err) => ({ error: err.message }));
  sel.innerHTML = models.map((m) => `<option>${esc(m)}</option>`).join("") || `<option value="">No models</option>`;
  const model = [state.ai.model, state.settings.aiModel].find((m) => models.includes(m));
  if (model) sel.value = model;
  state.ai.model = sel.value;
  if (error) said.textContent = error;
  // (The model's defaults, shown where nothing's set: what's used.)
  const defaults = async () => {
    if (!sel.value) return;
    const d = await api(`/api/ai/defaults?model=${encodeURIComponent(sel.value)}`).catch(() => null);
    if (!d || !page.isConnected) return;
    $(".o-temp", page).placeholder = String(d.temperature);
    $(".o-ctx", page).placeholder = String(d.numCtx);
    $(".o-ctx", page).title = `How much of the context it reads, in tokens (empty: ${d.numCtx}, the model's own${d.maxCtx ? `; the most it can: ${d.maxCtx}` : ""})`;
    if (d.maxCtx) $(".o-ctx", page).max = d.maxCtx;
  };
  sel.addEventListener("change", defaults);
  defaults();
  // (Kept at its end as the text grows, as it's shown again, resized, its font changed; scrolled up
  // from it by you (the wheel, keys, its scrollbar): left there till you scroll back down to it
  // (within a line or two). Only what you do stops it: not a scroll the text's change, the
  // layout's makes (they'd look like one).)
  let stick = true, dragging = false;
  const follow = () => stick && (ctx.scrollTop = ctx.scrollHeight);
  const near = () => ctx.scrollHeight - ctx.clientHeight - ctx.scrollTop <= 2 * (parseFloat(getComputedStyle(ctx).lineHeight) || 24);
  ctx.addEventListener("wheel", (e) => e.deltaY < 0 && (stick = false), { passive: true });
  ctx.addEventListener("keydown", (e) => /^(PageUp|ArrowUp|Home)$/.test(e.key) && (stick = false));
  ctx.addEventListener("pointerdown", (e) => (dragging = e.offsetX > ctx.clientWidth)); // (on its scrollbar)
  addEventListener("pointerup", () => (dragging = false));
  let last = 0;
  ctx.addEventListener("scroll", () => {
    const down = ctx.scrollTop > last;
    last = ctx.scrollTop;
    if (down && near()) stick = true;
    else if (!down && dragging) stick = false;
  });
  new ResizeObserver(follow).observe(ctx);
  for (const c of [".o-font", ".o-size"]) $(c, page).addEventListener("change", () => requestAnimationFrame(follow));
  let running = null;
  stop.addEventListener("click", () => running?.abort());
  // (The page left as it answers, its tab closed with it: stopped there, what's come kept. It
  // went on unseen, with no Stop, into a page that was gone, and was lost to the one opened next.)
  tab.aiStop = () => (running?.abort(), keep());
  // (What's loaded, and how much GPU memory it takes: Unload, all of them freed.)
  const unload = $(".unload", page);
  let loaded = [];
  const loadedNow = async () => {
    ({ loaded = [] } = await api("/api/ai/loaded").catch(() => ({})));
    const vram = loaded.reduce((n, m) => n + m.vram, 0);
    unload.hidden = !loaded.length;
    unload.textContent = `Unload (${vram ? `${(vram / 2 ** 30).toFixed(1)} GB GPU` : loaded.map((m) => m.name).join(", ")})`;
  };
  unload.addEventListener("click", async () => {
    running?.abort();
    for (const m of loaded) await post("/api/ai/unload", { model: m.name }).catch((err) => (said.textContent = err.message));
    loadedNow();
  });
  loadedNow();
  // (Enter: sent; Shift+Enter: a new line in it.)
  say.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || e.shiftKey || e.isComposing) return;
    e.preventDefault();
    send();
  });
  $(".send", page).addEventListener("click", () => send());
  const send = async () => {
    if (running) return;
    if (!sel.value) return void (said.textContent = "No model: Ollama's (ollama pull <model>).");
    const text = say.value.trim();
    // (The prefix, what's said (each line of it after "> "), the suffix (\n, \t
    // in them: a new line, a tab); then the model writes on from there (nothing said, after its own
    // last answer: chat, Ollama has the model write on in it).)
    const unescape = (v) => (v ?? "").replace(/\\(n|t|\\)/g, (_, c) => ({ n: "\n", t: "\t", "\\": "\\" })[c]);
    ctx.value += unescape(o.prefix);
    if (text) ctx.value += text.split("\n").map((l) => `> ${l}`).join("\n"); // (no line breaks of its own: the prefix's, the suffix's)
    ctx.value += unescape(o.suffix);
    say.value = "";
    keep();
    stick = true;
    follow();
    const request = { model: sel.value, mode: o.mode, think: !!o.think, options: { ...(o.temperature != null ? { temperature: o.temperature } : {}), ...(o.numCtx ? { num_ctx: o.numCtx } : {}) } };
    if (o.mode === "raw") request.prompt = ctx.value;
    else {
      request.messages = aiMessages(ctx.value);
    }
    think.hidden = !o.think;
    thought.textContent = "";
    running = new AbortController();
    Object.assign(stop, { hidden: false });
    ctx.readOnly = true;
    said.textContent = "…";
    try {
      const res = await fetch("/api/ai/generate", { method: "POST", headers: { "content-type": "application/json" }, signal: running.signal,
        body: JSON.stringify(request) });
      if (!res.ok) throw new Error((await res.text()) || res.statusText);
      // (Lines of JSON: {text}, its words; {thinking}, its thinking's.)
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      said.textContent = "";
      let rest = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        const parts = (rest + value).split("\n");
        rest = parts.pop();
        for (const p of parts) {
          if (!p) continue;
          const m = JSON.parse(p);
          if (m.thinking) (thought.textContent += m.thinking), (think.open ||= true);
          if (m.text) {
            ctx.value += m.text;
            follow();
          }
        }
      }
    } catch (err) {
      if (err.name !== "AbortError") said.textContent = err.message;
    }
    running = null;
    stop.hidden = true;
    ctx.readOnly = false;
    keep();
    loadedNow();
    if (state.here === tab) say.focus();
  };
  follow();
  requestAnimationFrame(follow); // (laid out, its font in)
  say.focus();
}

// ---------------------------------------------------------------- passwords

// Saved logins (server.js, passwords.js: each sealed, the keyring's key): a normal window's only.
const keepsPasswords = () => !PRIVATE && !state.incognito;

// A page's login (salir's page.js): one submitted, its username and password (asked whether to
// keep it, or to change the one kept; not if it's kept as it is); a login field clicked in the
// page (its own frame), the site's logins offered below it, the one picked filled in.
async function onLogin(tab, l) {
  if (!keepsPasswords() || !l.origin) return;
  const host = hostOf(l.origin);
  if (l.kind === "submit" && l.password) {
    const known = (await api(`/api/passwords?origin=${encodeURIComponent(l.origin)}`).catch(() => ({ usernames: [] }))).usernames;
    let change = false;
    if (known.includes(l.username)) {
      const kept = await post("/api/passwords/reveal", { origin: l.origin, username: l.username }).catch(() => null);
      if (kept?.password === l.password) return;
      change = true;
    }
    const who = l.username ? ` (${l.username})` : "";
    notice(change ? `Change the password kept for ${host}${who}?` : `Save the password for ${host}${who}?`, [
      [change ? "Change it" : "Save", () => post("/api/passwords", { origin: l.origin, username: l.username, password: l.password }).catch((err) => notice(`It couldn't be kept: ${err.message}`))],
      ["Not now", () => {}],
    ], { onDismiss: () => {} }); // (up a while: 30 s)
    return;
  }
  if (l.kind === "field" && l.main && tab.view) {
    const usernames = (await api(`/api/passwords?origin=${encodeURIComponent(l.origin)}`).catch(() => ({ usernames: [] }))).usernames;
    if (!usernames.length) return;
    const r = tab.box.getBoundingClientRect(), z = Math.pow(1.2, tab.zoom);
    openMenu(r.left + l.x * z, r.top + l.y * z + 2, usernames.map((u) => ({ label: u || "(no username)", icon: "key-round", run: () => fillLogin(tab, l.origin, u) })));
  }
}

// `username`'s login (`origin`'s) filled into the page: its username field (the one before its
// password field, or the one clicked) and its password, as if typed (the page's input events).
async function fillLogin(tab, origin, username) {
  const { password } = await post("/api/passwords/reveal", { origin, username });
  const fill = (u, p) => {
    const shown = (el) => el.getClientRects().length > 0;
    const set = (el, v) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, v);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    };
    const active = document.activeElement instanceof HTMLInputElement ? document.activeElement : null;
    const pw = (active?.type === "password" ? active : null) ?? [...document.querySelectorAll("input[type=password]")].find(shown);
    const scope = (pw ?? active)?.form ?? document;
    const users = [...scope.querySelectorAll("input")].filter((i) => shown(i) && /^(text|email|tel|)$/.test(i.type));
    const user = (active && active.type !== "password" && users.includes(active) ? active : null) ?? (pw ? users.filter((i) => i.compareDocumentPosition(pw) & Node.DOCUMENT_POSITION_FOLLOWING).at(-1) : users[0]);
    if (user && u) set(user, u);
    if (pw) set(pw, p);
  };
  // (Only in a page of the login's own site.)
  if (new URL(tab.url).origin !== origin) return;
  await cdp(tab.view, "Runtime.evaluate", { expression: `(${fill.toString()})(${JSON.stringify(username)}, ${JSON.stringify(password)})` });
}

// The saved logins: by site, each deleted; Brave's brought in.
async function passwordsPage() {
  if (!$(".passwords", page)) {
    page.innerHTML = `<div class="bp passwords"><h1>Passwords <span class="grow"></span><button class="import">Import from Brave</button></h1>
      <p class="about">Logins kept as they're used in a normal window (asked first), each encrypted with a key in the desktop's keyring; offered when a site's login field is clicked. <span class="pw-said"></span></p>
      <input class="search" type="search" placeholder="Search (site, username)" spellcheck="false"><div class="pw-list"></div></div>`;
    $(".passwords .import", page).addEventListener("click", async (e) => {
      const said = $(".pw-said", page);
      e.currentTarget.disabled = true;
      said.textContent = "Importing…";
      try {
        const r = await post("/api/passwords/import-brave", {});
        said.textContent = `Imported ${r.imported} from Brave${r.skipped ? ` (${r.skipped} kept here already, or not a site's)` : ""}.`;
      } catch (err) {
        said.textContent = `Not imported: ${err.message}`;
      }
      e.currentTarget.disabled = false;
      passwordsPage();
    });
    $(".passwords .search", page).addEventListener("input", () => passwordsPage());
  }
  const { logins = [] } = await api("/api/passwords").catch(() => ({}));
  const list = $(".pw-list", page);
  if (!list) return;
  const q = $(".passwords .search", page).value.trim().toLowerCase();
  const shown = logins.filter((l) => !q || l.origin.toLowerCase().includes(q) || l.username.toLowerCase().includes(q));
  list.innerHTML = shown.length ? "" : `<p class="about">${logins.length ? "None found." : "None kept yet."}</p>`;
  for (const l of shown) {
    const row = document.createElement("div");
    row.className = "pw-row";
    row.innerHTML = `<span class="pw-site"></span><span class="pw-user"></span><button class="del">Delete</button>`;
    $(".pw-site", row).textContent = hostOf(l.origin);
    $(".pw-user", row).textContent = l.username || "(no username)";
    confirmButton($(".del", row), async () => {
      await api(`/api/passwords?origin=${encodeURIComponent(l.origin)}&username=${encodeURIComponent(l.username)}`, { method: "DELETE" }).catch(() => {});
      passwordsPage();
    });
    list.append(row);
  }
}

// ---------------------------------------------------------------- sessions

// Saved sessions (sessions.js): a window's tabs, its profile's cookies (its logins) and its sites'
// local storage, in a file encrypted with a passphrase; opened again in a private window of its
// own. (Not kept: IndexedDB, session storage: Chromium can't put them back.)
async function sessionsPage() {
  if (!$(".sessions", page)) {
    page.innerHTML = `<div class="bp sessions"><h1>Sessions</h1>
      <p class="about">A window saved: its tabs, all its cookies (its logins with them), its open sites' local storage, in a file encrypted with a passphrase. Opened, it's a private window of its own, as it was saved; nothing of it kept unless it's saved again.</p>
      <form class="ses-save"><input class="name" placeholder="Its name" required spellcheck="false">
        <input class="pass" type="password" placeholder="Passphrase" required autocomplete="new-password">
        <input class="pass2" type="password" placeholder="Again" required autocomplete="new-password">
        <button>Save this window</button><span class="ses-said"></span></form>
      <div class="ses-list"></div></div>`;
    $(".ses-save", page).addEventListener("submit", async (e) => {
      e.preventDefault();
      const f = e.currentTarget, said = $(".ses-said", f);
      const [name, pass, pass2] = [$(".name", f).value.trim(), $(".pass", f).value, $(".pass2", f).value];
      if (pass !== pass2) return void (said.textContent = "The passphrases aren't the same.");
      said.textContent = "Saving…";
      try {
        const data = await captureSession();
        await post("/api/sessions/save", { name, passphrase: pass, data });
        said.textContent = `Saved: ${data.tabs.length} tab${data.tabs.length === 1 ? "" : "s"}, ${data.cookies.length} cookies, ${Object.keys(data.storage).length} sites' storage.`;
        $(".pass", f).value = $(".pass2", f).value = "";
        sessionsPage();
      } catch (err) {
        said.textContent = `Not saved: ${err.message}`;
      }
    });
  }
  const { sessions = [] } = await api("/api/sessions").catch(() => ({}));
  const list = $(".ses-list", page);
  if (!list) return;
  const seen = new Set();
  sessions.forEach((x, i) => {
    seen.add(x.file);
    let row = [...list.children].find((r) => r.dataset.file === x.file);
    if (!row) {
      row = document.createElement("form");
      row.className = "ses-row";
      row.dataset.file = x.file;
      row.innerHTML = `<div class="ses-text"><div class="ses-name"></div><div class="ses-when"></div></div>
        <input class="pass" type="password" placeholder="Its passphrase" autocomplete="off"><button type="button" class="save">Save</button><button class="open">Open</button><button type="button" class="del">Delete</button><span class="ses-said"></span>`;
      // (This window saved over it: its passphrase the one it has.)
      $(".save", row).addEventListener("click", async () => {
        const said = $(".ses-said", row);
        said.textContent = "Saving…";
        try {
          const data = await captureSession();
          await post("/api/sessions/save", { name: x.name, file: x.file, passphrase: $(".pass", row).value, data, replace: true });
          $(".pass", row).value = "";
          said.textContent = `Saved over it: ${data.tabs.length} tab${data.tabs.length === 1 ? "" : "s"}, ${data.cookies.length} cookies.`;
          sessionsPage();
        } catch (err) {
          said.textContent = err.message;
        }
      });
      row.addEventListener("submit", async (e) => {
        e.preventDefault();
        const said = $(".ses-said", row);
        said.textContent = "Opening…";
        try {
          const r = await post("/api/sessions/open", { file: x.file, passphrase: $(".pass", row).value });
          $(".pass", row).value = "";
          said.textContent = `Opened in a new private window (${r.tabs} tab${r.tabs === 1 ? "" : "s"}).`;
        } catch (err) {
          said.textContent = err.message;
        }
      });
      confirmButton($(".del", row), async () => {
        await api(`/api/sessions?file=${encodeURIComponent(x.file)}`, { method: "DELETE" }).catch((err) => notice(err.message));
        sessionsPage();
      });
    }
    if (list.children[i] !== row) list.insertBefore(row, list.children[i] ?? null);
    $(".ses-name", row).textContent = x.name;
    $(".ses-when", row).textContent = `saved ${new Date(x.saved).toLocaleString()} · ${Math.max(1, Math.round(x.size / 1024))} KB`;
  });
  for (const r of [...list.children]) if (!seen.has(r.dataset.file)) r.remove();
  if (!sessions.length) list.innerHTML = `<p class="about">None saved yet.</p>`;
}

// This window as a session: its tabs (web pages'), its profile's cookies (all: logins with them),
// its open sites' local storage (each site's once, read in its tab).
async function captureSession() {
  const tabs = stripTabs().filter((t) => t.view && /^https?:/.test(t.url ?? ""));
  if (!tabs.length) throw new Error("no web pages open in this window");
  const cookies = (await cdp(tabs[0].view, "Network.getAllCookies")).result?.cookies ?? [];
  const storage = {};
  for (const t of tabs) {
    const origin = new URL(t.url).origin;
    if (origin in storage) continue;
    const r = await cdp(t.view, "Runtime.evaluate", { expression: "JSON.stringify(Object.entries(localStorage))", returnByValue: true }).catch(() => null);
    const items = JSON.parse(r?.result?.result?.value ?? "[]");
    if (items.length) storage[origin] = items;
  }
  const here = tabs.indexOf(state.here);
  const aiOpen = state.tabs.some((t) => internalOf(t.url) === "ai");
  return { saved: Date.now(), tabs: tabs.map((t) => ({ url: t.url, title: t.title })), here: Math.max(0, here), cookies, storage, ai: { ...state.ai, open: aiOpen } };
}

// A tab's page loaded (its next "loading": false), or `ms` gone.
const loaded = (tab, ms = 15_000) => new Promise((resolve) => {
  (tab.loadedWaiters ??= []).push(resolve);
  setTimeout(resolve, ms);
});

// A saved session put in this (new, private) window: its cookies first, then each site's local
// storage (written in a page of the site's own, its robots.txt: a site reads it as it loads),
// then its tabs, the one shown as it was.
async function restoreSession(data) {
  const first = newTab("about:blank");
  // (Its view made: answers a DevTools call.)
  for (let i = 0; i < 40; i++) {
    if (await cdp(first.view, "Runtime.evaluate", { expression: "1" }, 500).then(() => true, () => false)) break;
  }
  const cookieParam = (c) => ({
    name: c.name, value: c.value, domain: c.domain, path: c.path, secure: c.secure, httpOnly: c.httpOnly,
    ...(c.sameSite ? { sameSite: c.sameSite } : {}), ...(c.session || !(c.expires > 0) ? {} : { expires: c.expires }),
    ...(c.priority ? { priority: c.priority } : {}), ...(c.sourceScheme ? { sourceScheme: c.sourceScheme } : {}),
    ...(c.partitionKey && typeof c.partitionKey === "object" ? { partitionKey: c.partitionKey } : {}),
  });
  if (data.cookies?.length) await cdp(first.view, "Network.setCookies", { cookies: data.cookies.map(cookieParam) });
  for (const [origin, items] of Object.entries(data.storage ?? {})) {
    first.view.send({ go: `${origin}/robots.txt` });
    await loaded(first);
    await cdp(first.view, "Runtime.evaluate", { expression: `(${((items) => { for (const [k, v] of items) localStorage.setItem(k, v); }).toString()})(${JSON.stringify(items)})` }).catch(() => {});
  }
  if (data.ai) state.ai = { model: data.ai.model ?? "", context: data.ai.context ?? "", options: data.ai.options ?? {} };
  if (data.ai?.open) openInternal("ai");
  const tabs = data.tabs ?? [];
  if (!tabs.length) return;
  first.view.send({ go: tabs[0].url });
  tabs.slice(1).forEach((t) => newTab(t.url, { background: true }));
  const shown = stripTabs()[data.here ?? 0];
  if (shown) select(shown);
}

// ---------------------------------------------------------------- userscripts

// The userscripts (userscripts.js: ~/.config/phil/userscripts): each switched on or off, edited
// (textedit), a new one; a page loaded again takes a change. Its rows by file, changed in place.
async function userscriptsPage() {
  if (!$(".userscripts", page)) {
    page.innerHTML = `<div class="bp userscripts"><h1>Userscripts <span class="grow"></span><button class="folder">Open the folder</button><button class="new">New userscript</button></h1>
      <p class="about">Scripts of yours run in the pages they match, before the page's own (a <code>.user.js</code> file each, the usual header: <code>@match</code>, <code>@run-at</code>; phil's look and Markdown with <code>@require phil:style</code>, <code>@require phil:markdown</code>). A change takes as a page is loaded again.</p>
      <div class="us-list"></div></div>`;
    // (A new one: made, opened in textedit; its name, its @name.)
    $(".userscripts .new", page).addEventListener("click", () => post("/api/userscripts", { create: "New userscript" }).catch((err) => notice(`It couldn't be made: ${err.message}`)));
    $(".userscripts .folder", page).addEventListener("click", () => post("/api/userscripts", { folder: true }));
  }
  let unreachable = null;
  const { scripts } = await api("/api/userscripts").catch((err) => ((unreachable = err), { scripts: [] }));
  const list = $(".us-list", page);
  if (!list) return;
  if (unreachable) return void (list.innerHTML = `<p class="about">The userscripts couldn't be read: ${esc(unreachable.message || unreachable.name)} (it's tried again as it's shown).</p>`);
  const seen = new Set();
  scripts.forEach((s, i) => {
    seen.add(s.file);
    let row = [...list.children].find((r) => r.dataset.file === s.file);
    if (!row) {
      row = document.createElement("div");
      row.className = "us-row";
      row.dataset.file = s.file;
      row.innerHTML = `<label class="switch"><input type="checkbox"><span></span></label><div class="us-text"><div class="us-name"></div><div class="us-desc"></div><div class="us-matches"></div></div><button class="edit">Edit</button>`;
      $("input", row).addEventListener("change", (e) => post("/api/userscripts", { file: s.file, enabled: e.target.checked }));
      $(".edit", row).addEventListener("click", () => post("/api/userscripts", { edit: s.file }));
    }
    if (list.children[i] !== row) list.insertBefore(row, list.children[i] ?? null);
    $("input", row).checked = s.enabled;
    row.classList.toggle("off", !s.enabled);
    $(".us-name", row).textContent = s.name;
    $(".us-desc", row).textContent = s.description;
    $(".us-matches", row).innerHTML = [...s.matches.map((m) => `<code>${esc(m)}</code>`), ...s.requires.map((r) => `<span class="req">${esc(r)}</span>`), `<span class="req">${esc(s.runAt)}</span>`].join("");
  });
  for (const r of [...list.children]) if (!seen.has(r.dataset.file)) r.remove();
  if (!scripts.length) list.innerHTML = `<p class="about">None yet: New userscript.</p>`;
}

// The system's load (load.js): its numbers asked for every second while it's shown.
function systemLoadPage() {
  leavePage?.();
  leavePage = loadPage(page, { api, askPassword });
}

function renderPage(tab) {
  const name = internalOf(tab.url) ?? "newtab";
  page.dataset.page = name;
  ({ newtab: newTabPage, history: historyPage, bookmarks: bookmarksPage, downloads: downloadsPage, settings: settingsPage, playlist: playlistPage, load: systemLoadPage, userscripts: userscriptsPage, sessions: sessionsPage, passwords: passwordsPage, ai: aiPage })[name](tab);
}

// A new tab: the playlist's three latest not watched yet (if this window keeps one), what phil's
// music plays (with its controls), and phil's downloads and torrents under way; nothing else. The
// address bar has the keyboard (as it's made: `focus`).
async function newTabPage(tab, { focus = true } = {}) {
  if (!$(".newtab-blank", page)) {
    page.innerHTML = `<div class="newtab-blank">
      <section class="unwatched" hidden><div class="grid"></div></section>
      <section class="music-card" hidden><div class="heading">Music · phil</div><div class="card"><img class="cover" alt=""><div class="info"><div class="t"></div><div class="sub"></div>
        <div class="bar"><span></span></div></div><div class="controls"><button class="icon prev" title="Previous">${icon("skip-back")}</button><button class="icon toggle" title="Play or pause">${icon("play")}</button><button class="icon next" title="Next">${icon("skip-forward")}</button></div></div></section>
      <section class="transfers" hidden><div class="heading">Downloads and torrents · phil <a class="all" href="#">All downloads →</a></div><div class="list"></div></section></div>`;
    $(".transfers .all", page).addEventListener("click", (e) => (e.preventDefault(), openInternal("downloads")));
    $(".music-card .prev", page).addEventListener("click", () => musicCmd("previous"));
    $(".music-card .toggle", page).addEventListener("click", () => musicCmd("toggle"));
    $(".music-card .next", page).addEventListener("click", () => musicCmd("next"));
  }
  if (focus && tab === state.here) address.focus();
  newTabLive();
  if (!keepsPlaylist()) return;
  const { videos } = await api("/api/playlist/unwatched?limit=3").catch(() => ({ videos: [] }));
  const box = $(".newtab-blank .unwatched", page);
  if (!box || state.here !== tab) return;
  box.hidden = !videos.length;
  const grid = $(".grid", box), cards = new Map([...grid.children].map((c) => [c.dataset.video, c]));
  for (const v of videos) {
    const card = cards.get(v.video) ?? videoCard(tab, { play: (v) => startPlayer(tab, v.video) });
    cards.delete(v.video);
    fillCard(card, v);
    grid.append(card);
  }
  for (const c of cards.values()) c.remove();
}

// The new tab's live parts while it's shown: phil's music (its player's state) and its downloads
// (phil's socket: panda-dl's list, as it changes).
let newTabConn = null;
function newTabLive() {
  if (newTabConn) return;
  const listener = (p) => musicCard(p);
  musicListeners.add(listener);
  listener(musicNow);
  const stop = philDownloads((list) => {
    const box = $(".newtab-blank .transfers", page);
    if (!box) return;
    box.hidden = !list.length;
    transferRows($(".list", box), list, { limit: 5 });
  });
  newTabConn = { listener };
  leavePage = () => {
    musicListeners.delete(listener);
    stop();
    newTabConn = null;
  };
}
function musicCard(p) {
  const box = $(".newtab-blank .music-card", page);
  if (!box) return;
  const now = p?.now;
  box.hidden = !now;
  if (!now) return;
  const song = now.song;
  $(".t", box).textContent = song ? song.title || song.path?.split("/").pop() : now.station?.name ?? "";
  $(".sub", box).textContent = song ? [song.artist, song.album].filter(Boolean).join(" · ") : (typeof now.playing === "string" ? now.playing : now.playing?.title) ?? "radio";
  const cover = song?.path ? `${MUSIC}/cover?path=${encodeURIComponent(song.path)}` : now.station?.id ? `${MUSIC}/radio/logo?id=${encodeURIComponent(now.station.id)}` : "";
  const img = $(".cover", box);
  if (img.dataset.src !== cover) {
    img.dataset.src = cover;
    img.classList.remove("none");
    if (cover) img.src = cover;
    else img.removeAttribute("src"), img.classList.add("none");
    img.onerror = () => (img.removeAttribute("src"), img.classList.add("none")); // (none: an empty square)
  }
  $(".toggle use", box).setAttribute("href", `#i-${p.paused ? "play" : "pause"}`);
  $(".bar", box).hidden = !song || !(p.duration > 0);
  $(".bar span", box).style.width = `${p.duration > 0 ? Math.min(100, (p.position / p.duration) * 100) : 0}%`;
}
// ---------------------------------------------------------------- phil's downloads

// phil's downloads and torrents (panda-dl's, through phil's socket: as they change), to onList(list);
// its stop.
function philDownloads(onList) {
  const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/engine/embed/phil/ws`);
  ws.addEventListener("message", (e) => {
    const m = JSON.parse(e.data);
    if (m.downloads) onList(m.downloads);
  });
  return () => ws.close();
}
const underWay = (d) => !["completed", "error"].includes(d.state);
// A download's file (a torrent's folder) in a phil window.
const showInPhil = (path) => post("/engine/embed/musicview/api/show", { path }).catch((err) => notice(`phil couldn't show it: ${err.message}`));
// One under way stopped, what it had written gone.
const cancelTransfer = (d) => post("/engine/embed/phil/api/download", { action: "remove", id: d.id, deleteFile: true }).catch((err) => notice(`It couldn't be canceled: ${err.message}`));
// Their rows in `rows`, the latest first (`limit`: so many), each its download's (changed in place):
// clicked, shown in phil; one under way, its Cancel.
function transferRows(rows, list, { limit = Infinity } = {}) {
  const have = new Map([...rows.children].filter((r) => r.dataset.id).map((r) => [r.dataset.id, r]));
  for (const d of [...list].reverse().slice(0, limit)) {
    let row = have.get(String(d.id));
    have.delete(String(d.id));
    if (!row) {
      row = document.createElement("div");
      row.className = "transfer";
      row.dataset.id = d.id;
      row.innerHTML = `<div class="top"><div class="name"></div><button class="cancel">Cancel</button></div><div class="bar"><span></span></div><div class="detail"></div>`;
      row.addEventListener("click", (e) => !e.target.closest(".cancel") && row.d?.path && showInPhil(row.d.path));
      $(".cancel", row).addEventListener("click", () => ((row.querySelector(".cancel").disabled = true), cancelTransfer(row.d)));
    }
    row.d = d;
    $(".name", row).textContent = d.name || d.path?.split("/").pop() || "…";
    row.title = `${d.path || d.name || ""}\nClick: show it in phil`;
    $(".bar span", row).style.width = `${Math.min(100, d.percent ?? 0)}%`;
    const done = d.state === "completed";
    $(".detail", row).textContent = done ? `Done · ${size(d.total)}` : d.state === "error" ? `Failed: ${d.error ?? ""}`
      : [`${(d.percent ?? 0).toFixed(1)}%`, d.state === "paused" ? "paused" : d.speed ? `${size(d.speed)}/s` : "", d.total ? `of ${size(d.total)}` : "", d.seeds !== null && d.seeds !== undefined ? `${d.seeds} seeds, ${d.peers ?? 0} peers` : ""].filter(Boolean).join(" · ");
    row.classList.toggle("done", done);
    $(".cancel", row).hidden = !underWay(d);
    rows.append(row);
  }
  for (const r of have.values()) r.remove();
}

function historyPage(tab) {
  if (!$(".history", page)) {
    page.innerHTML = `<div class="bp history"><h1>History <span class="grow"></span><input type="search" placeholder="Search history" style="width:280px"><button class="clear">Clear…</button></h1><div class="list"></div></div>`;
    $("input", page).addEventListener("input", () => fill());
    $(".clear", page).addEventListener("click", (e) => {
      const r = e.currentTarget.getBoundingClientRect();
      const since = (ms) => async () => {
        await api(`/api/history?since=${ms}`, { method: "DELETE" });
        fill();
      };
      openMenu(r.right, r.bottom + 4, [
        { label: "The last hour", run: since(Date.now() - 3_600_000) },
        { label: "Today", run: since(new Date().setHours(0, 0, 0, 0)) },
        { label: "The last 7 days", run: since(Date.now() - 7 * 86_400_000) },
        { label: "All of it", run: since(0) },
      ], { right: true });
    });
  }
  const list = $(".list", page);
  const fill = async (before = null, append = false) => {
    const qy = $("input", page).value;
    const { visits } = await api(`/api/history?q=${encodeURIComponent(qy)}${before ? `&before=${before}` : ""}`);
    if (!append) list.replaceChildren();
    $(".more", list)?.remove();
    let day = append ? list.dataset.day : "";
    for (const v of visits) {
      const d = new Date(v.at);
      const label = d.toDateString() === new Date().toDateString() ? "Today" : d.toDateString() === new Date(Date.now() - 86_400_000).toDateString() ? "Yesterday" : d.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long", year: "numeric" });
      if (label !== day) list.insertAdjacentHTML("beforeend", `<div class="heading">${esc(label)}</div>`), (day = label);
      const row = document.createElement("a");
      row.className = "row";
      row.innerHTML = `<span class="when">${d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" })}</span>`;
      row.append(favicon(v.url, null));
      row.insertAdjacentHTML("beforeend", `<span class="t">${esc(v.title || v.url)}</span><span class="u">${esc(hostOf(v.url))}</span><button class="icon x" title="Forget this page">${icon("x")}</button>`);
      row.title = v.url;
      row.addEventListener("click", (e) => (e.target.closest(".x") ? null : e.ctrlKey ? newTab(v.url, { background: true }) : go(v.url, { tab })));
      row.addEventListener("auxclick", (e) => e.button === 1 && newTab(v.url, { background: true }));
      $(".x", row).addEventListener("click", async () => {
        await api(`/api/history?url=${encodeURIComponent(v.url)}`, { method: "DELETE" });
        fill();
      });
      list.append(row);
    }
    list.dataset.day = day;
    if (!list.children.length) list.innerHTML = `<div class="empty">${qy ? "Nothing found" : "Nothing yet"}</div>`;
    if (visits.length === 200) {
      const more = Object.assign(document.createElement("button"), { className: "more", textContent: "More" });
      more.addEventListener("click", () => fill(visits.at(-1).at, true));
      list.append(more);
    }
  };
  fill();
}

function bookmarksPage(tab) {
  const folderId = tab.arg ?? 1;
  const folders = state.bookmarks.filter((b) => b.folder);
  page.innerHTML = `<div class="bp"><h1>Bookmarks <span class="grow"></span><button class="newfolder">${icon("folder")} New folder</button><button class="import">Import from Brave</button></h1>
    <div class="bm-layout"><nav class="bm-folders"></nav><div class="bm-list"></div></div></div>`;
  const depth = (f) => (f.parent == null ? 0 : 1 + depth(folders.find((x) => x.id === f.parent) ?? { parent: null }));
  const order = [];
  const walk = (parent) => folders.filter((f) => f.parent === parent).sort((a, b) => a.position - b.position).forEach((f) => (order.push(f), walk(f.id)));
  walk(null);
  for (const f of order) {
    const b = document.createElement("button");
    b.innerHTML = `${icon(f.id === 1 ? "bookmark" : "folder")}<span>${esc(f.title)}</span>`;
    b.style.paddingLeft = `${10 + depth(f) * 14}px`;
    b.classList.toggle("here", f.id === folderId);
    b.addEventListener("click", () => ((tab.arg = f.id), renderPage(tab)));
    $(".bm-folders", page).append(b);
  }
  const list = $(".bm-list", page);
  const items = childrenOf(folderId);
  if (!items.length) list.innerHTML = `<div class="empty">Nothing in this folder</div>`;
  items.forEach((b, i) => {
    const row = document.createElement("div");
    row.className = "row";
    if (b.folder) row.innerHTML = `${icon("folder")}`;
    else row.append(favicon(b.url, null));
    row.insertAdjacentHTML("beforeend", `<a class="t">${esc(b.title || b.url)}</a><span class="u">${esc(b.folder ? "" : b.url)}</span>
      <button class="icon x up" title="Up" ${i ? "" : "disabled"}>${icon("chevron-up")}</button><button class="icon x edit" title="Edit">${icon("ellipsis-vertical")}</button><button class="icon x del" title="Delete">${icon("trash")}</button>`);
    $(".t", row).addEventListener("click", (e) => (b.folder ? ((tab.arg = b.id), renderPage(tab)) : e.ctrlKey ? newTab(b.url, { background: true }) : go(b.url, { tab })));
    $(".up", row).addEventListener("click", async () => {
      ({ bookmarks: state.bookmarks } = await post(`/api/bookmarks?id=${b.id}`, { before: items[i - 1].id }, "PUT"));
      renderBar();
      renderPage(tab);
    });
    $(".del", row).addEventListener("click", () => deleteBookmark(b.id));
    $(".edit", row).addEventListener("click", () => {
      row.innerHTML = `<input class="n" type="text" value="${esc(b.title)}">${b.folder ? "" : `<input class="a" type="text" value="${esc(b.url)}">`}
        <select class="f">${folders.filter((f) => f.id !== b.id).map((f) => `<option value="${f.id}" ${f.id === b.parent ? "selected" : ""}>${esc(f.title)}</option>`).join("")}</select><button class="primary ok">Save</button>`;
      $(".n", row).focus();
      const save = async () => {
        ({ bookmarks: state.bookmarks } = await post(`/api/bookmarks?id=${b.id}`, { title: $(".n", row).value, ...(b.folder ? {} : { url: $(".a", row).value }), parent: Number($(".f", row).value) }, "PUT"));
        renderBar();
        renderPage(tab);
      };
      $(".ok", row).addEventListener("click", save);
      row.addEventListener("keydown", (e) => e.key === "Enter" && save());
    });
    list.append(row);
  });
  $(".newfolder", page).addEventListener("click", async () => {
    ({ bookmarks: state.bookmarks } = await post("/api/bookmarks", { parent: folderId, title: "New folder", folder: true }));
    renderBar();
    renderPage(tab);
  });
  $(".import", page).addEventListener("click", importBrave);
}

async function importBrave({ quiet = false } = {}) {
  if (!quiet) notice("Taking in Brave's bookmarks and history…");
  try {
    const r = await post("/api/import-brave", {});
    state.bookmarks = r.bookmarksAll;
    state.settings.imported = true;
    renderBar();
    if (state.here && !state.here.view) renderPage(state.here);
    notice(`From Brave: ${r.bookmarks} bookmarks and ${r.pages} pages of history`);
  } catch (err) {
    if (quiet) return void put("/api/settings", { imported: true }); // (no Brave here: not asked again)
    notice(`Brave's couldn't be taken in: ${err.message}`);
  }
}

function settingsPage() {
  const s = state.settings;
  const mode = barMode();
  // (Each: its name; what it does, right-aligned against its control.)
  const row = (name, description, control) => `<span class="name">${name}</span><span class="desc">${description}</span><span class="ctl">${control}</span>`;
  page.innerHTML = `<div class="bp"><h1>Settings</h1><div class="settings">
    ${row("Search with", "What the address bar searches", `<select class="search">${Object.entries(state.engines).map(([k, e]) => `<option value="${k}" ${k === s.search ? "selected" : ""}>${esc(e.name)}</option>`).join("")}</select>`)}
    ${row("Suggestions", `Ask ${esc(state.engines.duckduckgo?.name ?? "")} for search suggestions as you type`, `<input type="checkbox" class="suggest" ${s.suggest ? "checked" : ""}>`)}
    ${row("Home page", "The home button's page (none: no home button)", `<input type="text" class="home" value="${esc(s.home)}" placeholder="None">`)}
    ${row("Ads and trackers", "Blocked as Brave and uBlock Origin block them: EasyList, EasyPrivacy and uBlock's lists, its scriptlets (YouTube's ads), fetched weekly; for new tabs", `<input type="checkbox" class="ads" ${s.blockAds ? "checked" : ""}>`)}
    ${row("Bookmarks bar", "Shown always, on new tabs only, or never (Ctrl+Shift+B: always or never)", `<select class="bar">${[["always", "Always"], ["newtab", "On new tabs"], ["never", "Never"]].map(([v, l]) => `<option value="${v}" ${v === mode ? "selected" : ""}>${l}</option>`).join("")}</select>`)}
    ${row("From Brave", s.imported ? "Its bookmarks and history taken in; again adds what's new" : "Its bookmarks and history taken in", `<button class="import">Import</button>`)}
    ${row("History", "Where you've been, to search or clear", `<button class="history">History…</button>`)}
    ${row("Notifications", Object.keys(state.notifications).length ? "Sites allowed (on the desktop's notifications) or blocked; ×: asked again" : "Sites that ask are asked about once: allowed, they show on the desktop's notifications", `<div class="sites"></div>`)}
    <p class="hint wide">${state.kept === false ? "An incognito engine keeps nothing: history and bookmarks are only in memory here." : "History and bookmarks are kept in phil's PostgreSQL database (~/.local/share/phil/postgres)."}</p>
      <h2 class="wide advanced">Advanced</h2>
    <p class="hint wide">For every window. Applied when phil next restarts.</p>
    ${row("WebGPU", "Lets pages use the GPU through WebGPU (Chromium's enable-unsafe-webgpu, ignore-gpu-blocklist)", `<input type="checkbox" class="webgpu" disabled>`)}
    ${row("Chromium switches", "Passed to Chromium as it starts, separated by spaces: name or name=value (features add to salir's)", `<input type="text" class="flags" spellcheck="false" placeholder="ignore-gpu-blocklist" disabled>`)}
    ${row("Frames on the GPU", "Pages' frames shared with the window on the GPU; off: copied through memory (slower; if a driver misbehaves)", `<input type="checkbox" class="shared" disabled>`)}
    <span class="name restart-row" hidden></span><span class="desc restart-row" hidden>Changed: not applied yet</span><span class="ctl restart-row" hidden><button class="restart-now">Restart now</button></span>
</div></div>`;
  const save = (changes) => {
    Object.assign(state.settings, changes);
    put("/api/settings", changes);
    renderBar();
    updateToolbar();
  };
  versionRow();
  $(".search", page).addEventListener("change", (e) => save({ search: e.target.value }));
  $(".suggest", page).addEventListener("change", (e) => save({ suggest: e.target.checked }));
  $(".home", page).addEventListener("change", (e) => save({ home: e.target.value.trim() ? addressFor(e.target.value) : "" }));
  $(".ads", page).addEventListener("change", (e) => save({ blockAds: e.target.checked }));
  $(".bar", page).addEventListener("change", (e) => save({ bookmarksBar: e.target.value }));
  $(".import", page).addEventListener("click", importBrave);
  $(".history", page).addEventListener("click", () => openInternal("history"));
  advancedSettings();
  for (const [origin, allowed] of Object.entries(state.notifications)) {
    const site = document.createElement("div");
    site.className = "site";
    site.innerHTML = `<span class="o"></span><span class="a"></span><button class="icon x" title="Forget: asked again">${icon("x")}</button>`;
    $(".o", site).textContent = origin.replace(/^https?:\/\//, "");
    $(".a", site).textContent = allowed ? "Allowed" : "Blocked";
    $(".x", site).addEventListener("click", () => post("/api/notifications", { origin, allowed: null }).catch(() => {}));
    $(".sites", page).append(site);
  }
}

// ---------------------------------------------------------------- keys

/** A key the browser keeps ("Ctrl+L"): done. True: it was one. */
function runKey(combo) {
  const tab = state.here;
  const view = tab?.view;
  // (The strip's tabs, in turn; from one of the browser's pages, from the tab before it.)
  const strip = stripTabs();
  const tabAt = (by) => strip[(Math.max(0, strip.indexOf(isButtonTab(tab) ? state.lastStrip : tab)) + by + strip.length) % strip.length];
  const alt = /^Alt\+([1-9])$/.exec(combo);
  if (alt) return select(Number(alt[1]) === 9 ? strip.at(-1) : strip[Number(alt[1]) - 1]), true;
  const actions = {
    "Ctrl+T": () => newTab(""), "Ctrl+W": () => close(tab), "Ctrl+F4": () => close(tab), "Ctrl+Shift+T": reopen,
    "Ctrl+Tab": () => select(tabAt(1)), "Ctrl+PageDown": () => select(tabAt(1)), "Ctrl+Shift+Tab": () => select(tabAt(-1)), "Ctrl+PageUp": () => select(tabAt(-1)),
    "Ctrl+L": focusAddress, "Alt+D": focusAddress, "F6": focusAddress,
    "Ctrl+K": () => {
      focusAddress(false);
      address.value = "";
      closeSuggest();
    },
    "Alt+ArrowLeft": () => view?.send({ back: true }), "Alt+ArrowRight": () => view?.send({ forward: true }),

    "Alt+Home": () => state.settings.home && go(state.settings.home),
    "F5": () => view?.send({ reload: false }), "Ctrl+R": () => view?.send({ reload: false }), "Ctrl+F5": () => view?.send({ reload: true }), "Ctrl+Shift+R": () => view?.send({ reload: true }),
    "Ctrl+F": openFind, "F3": () => runFind(true, true), "Ctrl+G": () => runFind(true, true), "Shift+F3": () => runFind(false, true), "Ctrl+Shift+G": () => runFind(false, true),
    "Ctrl+D": bookmarkPage, "Ctrl+Shift+B": toggleBar, "Ctrl+Shift+O": () => openInternal("bookmarks"), "Ctrl+H": () => openInternal("history"), "Ctrl+J": () => openInternal("downloads"),
    "Ctrl+=": () => zoomStep(1), "Ctrl++": () => zoomStep(1), "Ctrl+Shift++": () => zoomStep(1), "Ctrl+-": () => zoomStep(-1), "Ctrl+0": () => zoom(0),
    "Ctrl+P": print, "Ctrl+S": () => view && startDownload(tab, tab.url),
    "Ctrl+N": () => post("/api/window", {}), "Ctrl+Shift+N": () => post("/api/window", { private: true }),
    "F11": () => fullscreen(!document.body.classList.contains("fullscreen")),
    "F12": () => view?.send({ devtools: true }), "Ctrl+Shift+I": () => view?.send({ devtools: true }),
    "Ctrl+U": () => view && newTab(`view-source:${tab.url}`, { after: tab }),
  };
  const run = actions[combo];
  if (!run) return false;
  run();
  return true;
}

// The same keys while the browser's page has the keyboard (but what a field needs for itself).
function comboOf(e) {
  const k = e.key.length === 1 ? e.key.toUpperCase() : e.key;
  return [e.ctrlKey && "Ctrl", e.altKey && "Alt", e.shiftKey && "Shift", e.metaKey && "Super", k].filter(Boolean).join("+");
}

addEventListener("keydown", (e) => {
  if (dialog.open) return;
  if (e.key === "Escape") {
    if (!menu.hidden) return e.preventDefault(), closeMenu();
    if (document.body.classList.contains("fullscreen")) return fullscreen(false);
    if (state.here?.loading && document.activeElement !== address) return state.here.view?.send({ stop: true });
  }
  const clip = clipboardKey(e);
  if (clip) {
    e.preventDefault();
    return void fieldClipboard(clip);
  }
  const combo = comboOf(e);
  const field = e.target.closest?.("input, textarea, select");
  // (In a field, plain editing keys are its own: Ctrl+Z, Ctrl+A... aren't the browser's.)
  if (field && !KEYS.includes(combo)) return;
  if (KEYS.includes(combo) && runKey(combo)) e.preventDefault();
});

// ---------------------------------------------------------------- start

// A link the browser's own page opens elsewhere (middle-clicked): a tab after the one shown,
// behind or in front (salir's {openUrl}).
globalThis.salir?.on((m) => m?.openUrl && newTab(m.openUrl.url, { background: m.openUrl.disposition === "background", after: state.here }));

async function start() {
  const s = await api("/api/state");
  Object.assign(state, { settings: s.settings, engines: s.engines, bookmarks: s.bookmarks, zoom: s.zoom, adblock: s.adblock, unblocked: s.unblocked ?? null, userscripts: s.userscripts ?? null, incognito: s.incognito, kept: s.kept, tools: s.tools ?? {}, downloadsDir: s.downloadsDir, notifications: s.notifications ?? {} });
  document.body.classList.toggle("private", PRIVATE || s.incognito);
  $("#private-badge").hidden = !(PRIVATE || s.incognito);
  renderBar();
  // The tabs of the last window closed, opened again (its own session, given: a window opened to
  // take one), then those it was given.
  const urls = params.getAll("url");
  // (A tab dragged out of another window into this new one: its page, live: adoptTab.)
  const adopted = (() => {
    try {
      return params.get("adopt") ? JSON.parse(params.get("adopt")) : null;
    } catch {
      return null;
    }
  })();
  const kept = PRIVATE || s.incognito ? null : await api(`/api/restore?window=${WINDOW_ID}${params.get("session") ? `&session=${encodeURIComponent(params.get("session"))}` : ""}`, { method: "POST" }).catch(() => null);
  if (kept?.ai) state.ai = { ...state.ai, ...kept.ai }; // (its AI page's, as the window had it)
  if (kept?.tabs?.length) {
    // (Each without its view till it's shown: all of them loading at once, a big window's took
    // the network, the processor and the GPU's memory as it started.)
    for (const t of kept.tabs) {
      const tab = newTab(t.url, { background: true, lazy: true });
      tab.title = t.title;
      updateTabElement(tab);
    }
    if (!urls.length && !adopted) select(state.tabs[kept.here] ?? state.tabs[0]); // (else what it was opened for is the one shown)
  }
  // (One of the browser's pages, `browser browser:load`: its button's, as if clicked.)
  // (A saved session opened: in this window, a private one, its cookies, storage and tabs.)
  const restore = params.get("restore") ? await api(`/api/sessions/restore?id=${encodeURIComponent(params.get("restore"))}`).catch(() => null) : null;
  if (restore) restoreSession(restore).catch((err) => notice(`The session couldn't be opened in full: ${err.message}`));
  else if (adopted) adoptTab(adopted);
  else if (urls.length) urls.forEach((u, i) => (internalOf(addressFor(u) ?? "") ? openInternal(internalOf(addressFor(u))) : newTab(addressFor(u) ?? "", { background: i > 0 })));
  else if (!kept?.tabs?.length) newTab("");
  keepSession();
  music();
  $("#btn-close").addEventListener("click", () => closeWindow());
  // `browser URL` with this window the one last used: new tabs here.
  const events = new EventSource(`/api/events?id=${WINDOW_ID}${PRIVATE ? "&private=1" : ""}`);
  events.onmessage = (e) => {
    const m = JSON.parse(e.data);
    // (One of the browser's pages, `browser browser:load`: its button's, as if clicked.)
    for (const u of m.open ?? []) internalOf(addressFor(u) ?? "") ? openInternal(internalOf(addressFor(u))) : newTab(addressFor(u) ?? "");
    if (m.notifications) notificationsDecided(m.notifications);
    // (A tab dragged out of another window, over this one: where it'd go marked; let go: opened there.)
    if ("dragOver" in m) dropMark(m.dragOver?.x ?? null);
    if (m.dropTab) {
      const at = stripAt(m.dropTab.x), strip = stripTabs();
      const t = m.dropTab.adopt != null ? adoptTab(m.dropTab) : newTab(m.dropTab.url);
      state.tabs.splice(state.tabs.indexOf(t), 1);
      state.tabs.splice(strip[at] ? state.tabs.indexOf(strip[at]) : state.tabs.length, 0, t);
      renderTabs();
    }
    if (m.unblocked && state.unblocked) unblockedChanged(m.unblocked);
    // (A userscript changed or switched: the views read them again, their pages loaded from then
    // on; the page of them drawn again.)
    if (m.userscripts) {
      for (const t of state.tabs) if (state.userscripts) t.view?.send({ userscripts: state.userscripts });
      // (A script saved, switched: the pages it applies to loaded again, it as it is now.)
      for (const t of state.tabs) if (t.view && (m.reload ?? []).some((p) => matchesPattern(p, t.url))) reloadTab(t);
      if (state.here && internalOf(state.here.url) === "userscripts") userscriptsPage();
    }
    if (Array.isArray(m.setCookies)) takeCookies(m.setCookies);
    // (Exit, from any window's menu: its tabs kept, to open again as the browser starts; closed.)
    if (m.exit) closeWindow(); // (its tabs kept already)
    if (m.notificationClick) notificationClicked(m.notificationClick);
    if (m.notificationClosed) state.tabs.find((t) => t.id === m.notificationClosed.tab)?.view?.send({ notificationEvent: { id: m.notificationClosed.id, type: "close" } });
    if (m.job) onDownload({ ...m.job, id: `job:${m.job.id}`, jobId: m.job.id, job: true });
    // The playlist changed (a video added, what's known of it found, one removed): shown again.
    if (m.playlist) for (const t of state.tabs) if (t.page && internalOf(t.url) === "playlist") playlistPage(t);
    if (m.playlist?.day !== undefined || m.playlist?.video) syncYouTube(true); // (a video added or taken away: on YouTube too)
    if (m.playlist && state.here && !state.here.view && internalOf(state.here.url) === "newtab") newTabPage(state.here, { focus: false });
  };
  // (Its title, as Hyprland has it: which window a tab's dragged to, tab-over.)
  const focused = () => post("/api/focused", { id: WINDOW_ID, title: document.title }).catch(() => {});
  addEventListener("focus", focused);
  events.onopen = focused;
  // (Once it's settled: a page counting in its title was a request each.)
  let titled = 0;
  new MutationObserver(() => (clearTimeout(titled), (titled = setTimeout(() => post("/api/window-title", { id: WINDOW_ID, title: document.title }).catch(() => {}), 300))))
    .observe(document.head, { childList: true, characterData: true, subtree: true });
  const sized = new ResizeObserver(renderTabs); // (one for both: a resize was two)
  sized.observe(tabsEl);
  sized.observe($("#toolbar")); // (the window wider: the tabs' room, though the strip's not changed)
  new ResizeObserver(fitBar).observe($("#bookmarks-bar"));
  tooltips();
  ready();
  // The first time: Brave's bookmarks and history taken in, if it's here (once; Settings does it again).
  if (!s.settings.imported && !PRIVATE && !s.incognito && s.kept) importBrave({ quiet: true });
}

start();
