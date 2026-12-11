// mediaview: the movies and TV shows in the folders marked as media (a
// folder's Properties in phil), from every one in one place, matched with
// IMDb's titles and ratings on this computer (../media.js, ../imdb.js). As
// pictures or a list (columns that sort), what's been started first
// ("Continue watching"); a title's details at the side; videos played in
// videoplayer, shown in this page. In phil: the sidebar's Media, over the
// whole window; Esc or × comes back (a title's details closing first).
import { appUrl, closeWindow, embedOf, embedded, onCloseRequest, openOver, ready, tellParent, tooltips } from "../engine/ui/kit.js";

// The webview's own alert() and confirm() aren't shown in the engine's windows (salir's: confirm()
// answers no, unseen: "Forget it" and "leave out" never did anything, errors were never said).
// say(): a line at the foot of the page for a while. asked(): the button says what's asked, and a
// second click within 4 s is yes (resolves true; false as it goes back).
function say(message) {
  const el = Object.assign(document.createElement("div"), { textContent: String(message) });
  Object.assign(el.style, { position: "fixed", left: "50%", bottom: "24px", transform: "translateX(-50%)", maxWidth: "80vw", padding: "8px 14px", borderRadius: "8px", background: "#c33", color: "#fff", zIndex: 1000 });
  document.body.append(el);
  setTimeout(() => el.remove(), 7000);
}
const asking = new WeakMap(); // button -> its second click's (yes)
function asked(el, ask) {
  if (asking.has(el)) return asking.get(el)(), Promise.resolve(false); // (the second click: the first's promise says yes)
  return new Promise((resolve) => {
    const was = el.textContent;
    const back = (yes) => (clearTimeout(timer), asking.delete(el), (el.textContent = was), resolve(yes));
    const timer = setTimeout(() => back(false), 4000);
    asking.set(el, () => back(true));
    el.textContent = ask;
  });
}

tooltips(); // the page's own, in the theme's style (kit.js)

const $ = (sel) => document.querySelector(sel);
const put = (el, prop, value) => el[prop] !== value && (el[prop] = value);
const icon = (name, cls = "") => `<svg class="${cls}"><use href="#i-${name}"/></svg>`;
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

async function api(path, options) {
  const res = await fetch(path, options);
  if (!res.ok) throw Object.assign(new Error((await res.text()) || res.statusText), { status: res.status });
  return res.json();
}

function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let n = bytes;
  let i = -1;
  do {
    n /= 1024;
    i++;
  } while (n >= 1024 && i < units.length - 1);
  return `${n.toFixed(n < 10 ? 1 : 0)} ${units[i]}`;
}

// "3 days ago", "a year ago"...
const relative = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
function fromNow(ms) {
  const s = (ms - Date.now()) / 1000;
  for (const [unit, n] of [["year", 31536000], ["month", 2592000], ["week", 604800], ["day", 86400], ["hour", 3600], ["minute", 60]]) {
    if (Math.abs(s) >= n) return relative.format(Math.round(s / n), unit);
  }
  return relative.format(0, "minute");
}

// Elements as phil's own lists: kept for their data's key, made once, shown again when it changes.
function keyed(container, items, { key, kind = () => "", make, show }) {
  const old = new Map();
  for (const el of container.children) if (el.dataset.keyed !== undefined) old.set(el.dataset.keyed, el);
  const els = items.map((item) => {
    const k = String(key(item)), kd = String(kind(item));
    let el = old.get(k);
    if (el?.dataset.kind === kd) old.delete(k);
    else {
      el = make(item);
      el.dataset.keyed = k;
      el.dataset.kind = kd;
    }
    el.item = item;
    show(el, item);
    return el;
  });
  for (const el of old.values()) el.remove();
  let prev = null;
  for (const el of els) {
    let next = prev ? prev.nextElementSibling : container.firstElementChild;
    while (next && next.dataset.keyed === undefined) next = next.nextElementSibling;
    if (next !== el) container.insertBefore(el, next);
    prev = el;
  }
}

// How it was left (the tab, each tab's genre, the sort and which way, pictures or a list),
// to open the same way: kept by the server (store.js; not the browser's storage, which goes
// with the address, a new port at each start).
const remembered = await api("api/media/view").catch(() => ({}));
remembered.genre ??= {};
let rememberTimer = 0;
const remember = (key, value) => {
  remembered[key] = value;
  clearTimeout(rememberTimer);
  rememberTimer = setTimeout(() => api("api/media/view", { method: "PUT", body: JSON.stringify(remembered) }).catch(() => {}), 300);
};

const mediaView = document.body, mediaGrid = $(".mv-grid"), mediaDetail = $(".mv-detail");
const mediaContinue = $(".mv-continue"), mediaCols = $(".mv-cols");
const media = { dl: new Map(), lib: null, tab: remembered.tab === "shows" ? "shows" : "movies", open: null, openKey: null, loading: null, reverse: !!remembered.reverse };
if (remembered.sort) $(".mv-sort").value = remembered.sort;
const layoutNow = () => (remembered.layout === "list" ? "list" : "grid");

$(".mv-head .close").onclick = () => closeWindow();
mediaDetail.querySelector(".close").onclick = () => closeMediaDetail();
$('[data-layout="grid"]').innerHTML = icon("layout-grid");
$('[data-layout="list"]').innerHTML = icon("list");

// Shown (the window, or the keyboard given it in phil's): once there's something to see.
let isShown = false;
const shown = () => isShown || ((isShown = true), ready());

// Opened: the library as it was last time, at once, then as it is now (the
// folders looked through again: a drive asleep can take a while).
async function loadMedia() {
  if (!media.lib) {
    const last = await api("api/media?cached=1").catch(() => null);
    if (last && !media.lib) {
      media.lib = last;
      showMediaStatus(last.imdb);
      renderMedia();
      shown();
    }
  }
  if (!media.lib) mediaView.querySelector(".mv-status").textContent = "Looking through the media folders…";
  const loading = (media.loading = api("api/media").catch((err) => ({ error: err.message })));
  const lib = await loading;
  if (loading !== media.loading) return; // asked again since
  if (lib.error) return void (mediaView.querySelector(".mv-status").textContent = `Couldn't read the media folders: ${lib.error}`);
  media.lib = lib;
  showMediaStatus(lib.imdb);
  renderMedia();
  if (media.open) {
    const again = [...lib.movies, ...lib.shows].find((x) => mediaKey(x) === media.open || x.key === media.openKey);
    again ? openMediaDetail(again) : closeMediaDetail();
  }
}

const mediaKey = (x) => (x.id ? `tt${x.id}` : x.key);
const isShow = (x) => "seasons" in x;

// IMDb's data: there or not, being downloaded; and the media folders not there now.
function showMediaStatus(status) {
  const line = mediaView.querySelector(".mv-status");
  const away = (media.lib?.roots ?? []).filter((r) => !r.online);
  line.replaceChildren();
  const button = (label, onclick) => Object.assign(document.createElement("button"), { type: "button", className: "mv-link", textContent: label, onclick });
  const update = () => api("api/media/update", { method: "POST" }).then(showMediaStatus, (err) => say(err.message));
  if (status.building) {
    const { phase, done, total } = status.building;
    line.append(`${phase}${total ? ` ${Math.round((done / total) * 100)}%` : "…"} (IMDb's titles and ratings, on this computer)`);
  } else if (!status.ready) {
    line.append("Titles, years and ratings come from IMDb's datasets, downloaded to this computer (about 290 MB; 900 MB once built), so what's in your library stays here. ", button("Download them", update));
  } else {
    line.append(`Titles and ratings: IMDb's, of ${new Date(status.built).toLocaleDateString()}. `, button("Update", update));
  }
  if (status.error) line.append(` Couldn't update: ${status.error}`);
  // Media folders not there now: an unplugged drive (its titles shown as when last seen), or one
  // moved or deleted outside phil (which didn't see it go: Forget, then mark it where it is now).
  for (const r of away) {
    const forget = button("Forget it", async () => {
      if (!(await asked(forget, "Forget it? Click again"))) return;
      await api("api/media/forget", { method: "POST", body: JSON.stringify({ path: r.path }) }).catch((err) => say(err.message));
      loadMedia();
    });
    forget.title = "It was moved or deleted outside phil (phil carries it along when it moves it)";
    line.append(` ${r.path} isn't there now: its drive unplugged, or moved outside phil (shown as when last seen). `, forget);
  }
  // Not downloaded yet, or a folder not there: said at the top, where it's seen.
  line.classList.toggle("first", !status.ready || !!status.building || away.length > 0);
}

function onMediaStatus(status) {
  const was = media.lib?.imdb;
  if (media.lib) media.lib.imdb = status;
  showMediaStatus(status);
  if (was?.building && !status.building) loadMedia(); // built: matched again
}

for (const tab of mediaView.querySelectorAll(".mv-tabs [data-tab]")) {
  tab.onclick = () => {
    media.tab = tab.dataset.tab;
    remember("tab", media.tab);
    closeMediaDetail();
    renderMedia();
  };
}
mediaView.querySelector(".mv-filter").oninput = () => renderMedia();
mediaView.querySelector(".mv-genre").onchange = (e) => (remember("genre", { ...remembered.genre, [media.tab]: e.target.value }), renderMedia());
mediaView.querySelector(".mv-sort").onchange = () => ((media.reverse = false), remember("reverse", false), remember("sort", mediaView.querySelector(".mv-sort").value), renderMedia());
for (const b of mediaView.querySelectorAll(".mv-layout [data-layout]")) {
  b.onclick = () => {
    remember("layout", b.dataset.layout);
    renderMedia();
  };
}
// The list's column headings: sorted by it; again, the other way.
for (const h of mediaCols.querySelectorAll("[data-sort]")) {
  h.onclick = () => {
    const select = mediaView.querySelector(".mv-sort");
    media.reverse = select.value === h.dataset.sort ? !media.reverse : false;
    select.value = h.dataset.sort;
    remember("reverse", media.reverse);
    remember("sort", select.value);
    renderMedia();
  };
}

const MEDIA_SORTS = {
  added: (a, b) => b.added - a.added,
  rating: (a, b) => (b.rating ?? -1) - (a.rating ?? -1) || (b.votes ?? 0) - (a.votes ?? 0),
  votes: (a, b) => (b.votes ?? 0) - (a.votes ?? 0),
  year: (a, b) => (b.year ?? 0) - (a.year ?? 0),
  title: (a, b) => collator.compare(a.title, b.title),
  length: (a, b) => (b.minutes ?? 0) - (a.minutes ?? 0),
};

function renderMedia() {
  const lib = media.lib;
  if (!lib) return;
  for (const tab of mediaView.querySelectorAll(".mv-tabs [data-tab]")) {
    tab.setAttribute("aria-selected", String(tab.dataset.tab === media.tab));
    put(tab.querySelector(".n"), "textContent", String(lib[tab.dataset.tab].length));
  }
  const all = lib[media.tab];
  // Genres: those of what's in this tab.
  const genreSelect = mediaView.querySelector(".mv-genre");
  const genres = [...new Set(all.flatMap((x) => x.genres ?? []))].sort(collator.compare);
  if (genreSelect.options.length - 1 !== genres.length || genres.some((g, i) => genreSelect.options[i + 1].value !== g)) {
    genreSelect.replaceChildren(new Option("All genres", ""), ...genres.map((g) => new Option(g, g)));
  }
  const picked = remembered.genre[media.tab] ?? ""; // (this tab's; one none of its titles has now: all of them, still kept)
  put(genreSelect, "value", genres.includes(picked) ? picked : "");
  const q = mediaView.querySelector(".mv-filter").value.trim().toLowerCase();
  const genre = genreSelect.value, sort = mediaView.querySelector(".mv-sort").value;
  const list = all.filter((x) => (!q || x.title.toLowerCase().includes(q) || x.parsed.title.toLowerCase().includes(q)) && (!genre || x.genres?.includes(genre)));
  list.sort((a, b) => (media.reverse ? -1 : 1) * (MEDIA_SORTS[sort](a, b) || collator.compare(a.title, b.title)));

  // What's been started, latest first (not while looking for something).
  const going = q || genre ? [] : all.map((x) => ({ x, next: nextToPlay(x) }))
    .filter((c) => c.next?.resume && !((lib.dismissed?.[mediaKey(c.x)] ?? -1) >= c.next.at)) // (× on it: off, till it's watched again)
    .sort((a, b) => b.next.at - a.next.at).slice(0, 12);
  mediaView.querySelector(".mv-continue-wrap").hidden = !going.length;
  keyed(mediaContinue, going, { key: (c) => mediaKey(c.x), make: makeContinueCard, show: showContinueCard });

  const layout = layoutNow();
  for (const b of mediaView.querySelectorAll(".mv-layout [data-layout]")) b.setAttribute("aria-pressed", String(b.dataset.layout === layout));
  mediaCols.hidden = layout !== "list" || !list.length;
  for (const h of mediaCols.querySelectorAll("[data-sort]")) {
    h.classList.toggle("sorted", h.dataset.sort === sort);
    h.classList.toggle("reverse", h.dataset.sort === sort && media.reverse);
  }
  put(mediaCols.querySelector('[data-sort="length"]'), "textContent", media.tab === "shows" ? "Episodes" : "Length");
  mediaGrid.classList.toggle("list", layout === "list");
  keyed(mediaGrid, list, {
    key: mediaKey,
    kind: () => layout,
    make: layout === "list" ? makeMediaRow : makeMediaCard,
    show: layout === "list" ? showMediaRow : showMediaCard,
  });
  const empty = mediaView.querySelector(".mv-empty");
  empty.hidden = list.length > 0;
  empty.textContent = !lib.roots.length ? "No media folders yet: in a folder's Properties (right-click it), tick “A media folder”."
    : all.length ? "Nothing matches." : media.tab === "movies" ? "No movies in the media folders." : "No TV shows in the media folders.";
}

// A show's seasons' episodes (a season none of which is here: none listed till it's opened).
const episodesOf = (x) => x.seasons.flatMap((s) => s.episodes ?? []);
const mediaFiles = (x) => (isShow(x) ? episodesOf(x).flatMap((e) => e.files) : x.files);
// A file being downloaded (into a media folder: the server says, see onDownloads):
// {progress, speed, eta, state}, or null. Not played, and no picture of it, till it's done.
const downloadOf = (f) => (media.dl.has(f.path) ? media.dl.get(f.path) : f.downloading);
const playable = (f) => !f.offline && !downloadOf(f);
// A title's files being downloaded, together: {progress, speed, eta, count}, or null.
function titleDownload(x) {
  const dls = mediaFiles(x).map(downloadOf).filter(Boolean);
  if (!dls.length) return null;
  return {
    progress: dls.reduce((n, d) => n + (d.progress ?? 0), 0) / dls.length,
    speed: dls.reduce((n, d) => n + (d.speed ?? 0), 0) || null,
    eta: Math.max(...dls.map((d) => d.eta ?? 0)) || null,
    count: dls.length,
    transfer: dls.find((d) => d.transfer)?.transfer ?? null,
  };
}
const etaText = (s) => (!s ? "" : s < 90 ? `${Math.round(s)} s left` : s < 5400 ? `${Math.round(s / 60)} min left` : `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min left`);
const downloadText = (d) => [`Downloading ${Math.floor((d.progress ?? 0) * 100)}%`, d.speed ? `${formatSize(d.speed)}/s` : "", etaText(d.eta), d.state && d.state !== "downloading" ? d.state : ""].filter(Boolean).join(" \u00b7 ");

const firstFile = (x) => mediaFiles(x).find(playable) ?? mediaFiles(x).find((f) => !f.offline) ?? mediaFiles(x)[0];
const posterUrl = (x) => {
  const f = firstFile(x);
  return f && playable(f) ? `api/media/poster?path=${encodeURIComponent(f.path)}` : "";
};
// Pictures that couldn't be made (a video phil can't read): blank, not asked for again.
const noPicture = new Set();
const putSrc = (img, src) => {
  if (noPicture.has(src)) src = "";
  if (img.getAttribute("src") === (src || null)) return;
  if (src) img.setAttribute("src", src);
  else img.removeAttribute("src");
  img.onerror = () => {
    noPicture.add(img.getAttribute("src"));
    img.removeAttribute("src");
    img.closest(".mv-d-hero")?.classList.add("empty");
  };
};
const QUALITY_RANK = { "2160p": 4, "1080p": 3, "720p": 2, "576p": 1, "480p": 1 };
const SOURCE_RANK = { BluRay: 3, "WEB-DL": 2, WEBRip: 2, WEB: 2, HDTV: 1, DVD: 0 };
const bestQuality = (files) => files.map((f) => f.quality).filter(Boolean).sort((a, b) => (QUALITY_RANK[b] ?? 0) - (QUALITY_RANK[a] ?? 0))[0] ?? "";
const runtime = (minutes) => (minutes ? `${Math.floor(minutes / 60) ? `${Math.floor(minutes / 60)} h ` : ""}${minutes % 60} min` : "");
const episodeName = (e) => `S${e.season ?? "?"} E${e.episode ?? "?"}${e.title ? ` · ${e.title}` : ""}`;
const votesText = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n ?? 0));

/**
 * What playing `x` plays: {file, episode, resume, at}. A movie: the copy
 * that was started (to go on from there), or the best one here. A show: the
 * episode last watched if it wasn't finished, else the one after it, else the
 * first. `resume`: it goes on from where it was left (or on to the next
 * episode); `at`: when that was watched.
 */
function nextToPlay(x) {
  if (!isShow(x)) {
    const files = x.files.filter(playable);
    const started = files.filter((f) => typeof f.watched === "number").sort((a, b) => (b.watchedAt ?? 0) - (a.watchedAt ?? 0))[0];
    if (started) return { file: started, resume: true, at: started.watchedAt ?? 0 };
    const best = [...files].sort((a, b) => (QUALITY_RANK[b.quality] ?? 0) - (QUALITY_RANK[a.quality] ?? 0) || (SOURCE_RANK[b.source] ?? 0) - (SOURCE_RANK[a.source] ?? 0))[0];
    return best ? { file: best, resume: false } : null;
  }
  const eps = episodesOf(x).filter((e) => e.files.length);
  let last = -1, at = 0;
  eps.forEach((e, i) => {
    for (const f of e.files) if (f.watched !== null && (f.watchedAt ?? 0) >= at) (last = i), (at = f.watchedAt ?? 0);
  });
  const online = (e) => e?.files.find(playable);
  if (last === -1) return online(eps[0]) ? { file: online(eps[0]), episode: eps[0], resume: false } : null;
  const lastEp = eps[last], lastFile = lastEp.files.find((f) => f.watched !== null);
  if (typeof lastFile.watched === "number" && playable(lastFile)) return { file: lastFile, episode: lastEp, resume: true, at };
  const after = eps.slice(last + 1).find((e) => online(e));
  return after ? { file: online(after), episode: after, resume: true, at } : null;
}

// How far it's been watched, 0 to 1 (null: not started): a movie's started copy; a show's episodes here.
function progressOf(x) {
  if (isShow(x)) {
    const eps = episodesOf(x).filter((e) => e.files.length);
    const done = eps.filter((e) => e.files.some((f) => f.watched === "done")).length;
    return done ? done / eps.length : null;
  }
  if (x.files.some((f) => f.watched === "done")) return 1;
  const t = Math.max(...x.files.map((f) => (typeof f.watched === "number" ? f.watched : 0)));
  return t && x.minutes ? Math.min(0.97, t / (x.minutes * 60)) : t ? 0.5 : null;
}

function play(x) {
  const next = nextToPlay(x);
  if (next) playMedia(next.file);
}

function mediaMeta(x, short = false) {
  const parts = [];
  if (isShow(x)) {
    if (x.year) parts.push(x.endYear && x.endYear !== x.year ? `${x.year}–${x.endYear}` : x.type === "tvSeries" && !x.endYear ? `${x.year}–` : String(x.year));
  } else if (x.year) parts.push(String(x.year));
  if (!short && x.rating) parts.push(`★ ${x.rating.toFixed(1)} (${votesText(x.votes)} votes)`);
  if (isShow(x)) {
    const have = episodesOf(x).filter((e) => e.files.length).length;
    parts.push(`${have} episode${have === 1 ? "" : "s"}${short ? "" : ` here, of ${x.seasonCount} season${x.seasonCount === 1 ? "" : "s"}`}`);
  } else if (x.minutes) parts.push(runtime(x.minutes));
  return parts.join(" · ");
}

function mediaBadges(x) {
  const files = mediaFiles(x), badges = [];
  const dl = titleDownload(x);
  if (dl) badges.push([`\u2193 ${Math.floor(dl.progress * 100)}%`, "downloading", `${dl.count > 1 ? `${dl.count} files: ` : ""}${downloadText(dl)}${dl.transfer ? "\nClick: in phil's Transfers" : ""}`]);
  if (x.match === "guess") badges.push(["?", "guess", "A guess: is it right?"]);
  if (x.match === "none") badges.push(["!", "none", "Not found in IMDb's titles"]);
  if (files.every((f) => f.offline)) badges.push(["⏏", "offline", "Its drive isn't there"]);
  if (!isShow(x) && files.some((f) => f.watched === "done")) badges.push(["✓", "watched", "Watched"]);
  return badges;
}

const putBadges = (box, badges) => {
  const html = badges.map(([t, c, title]) => `<span class="b ${c}" title="${title}">${t}</span>`).join("");
  if (box.innerHTML !== html) box.innerHTML = html;
};

const mediaTooltip = (x) => `${x.title}${x.year ? ` (${x.year})` : ""}\n${mediaMeta(x)}${x.genres?.length ? `\n${x.genres.join(", ")}` : ""}`;

// A title as a picture: its frame, rating, how far it's been watched; a play button on it.
function makeMediaCard() {
  const card = document.createElement("button");
  card.type = "button";
  card.className = "mv-card";
  card.innerHTML = `<div class="mv-poster"><img loading="lazy" alt=""><span class="mv-badges"></span><span class="mv-rating"></span><span class="mv-q"></span><span class="mv-bar"><span></span></span><span class="mv-play-over" title="Play">${icon("play")}</span></div><span class="mv-title"></span><span class="mv-meta"></span>`;
  card.onclick = (e) => (e.target.closest(".b.downloading") ? showTransfer(titleDownload(card.item)?.transfer)
    : e.target.closest(".mv-play-over") ? play(card.item) : openMediaDetail(card.item));
  return card;
}

// The bar under a title's picture: how far it's downloaded, while it is; else how far it's been watched.
function showBar(bar, x) {
  const dl = titleDownload(x), p = dl ? dl.progress : progressOf(x);
  bar.hidden = p === null;
  put(bar.firstElementChild.style, "width", `${Math.round((p ?? 0) * 100)}%`);
  bar.classList.toggle("done", !dl && p === 1);
  bar.classList.toggle("dl", !!dl);
}

function showMediaCard(card, x) {
  putSrc(card.querySelector("img"), posterUrl(x));
  put(card.querySelector(".mv-title"), "textContent", x.title);
  put(card.querySelector(".mv-meta"), "textContent", mediaMeta(x, true));
  put(card, "title", mediaTooltip(x));
  put(card.querySelector(".mv-rating"), "textContent", x.rating ? `★ ${x.rating.toFixed(1)}` : "");
  put(card.querySelector(".mv-q"), "textContent", isShow(x) ? "" : bestQuality(x.files));
  putBadges(card.querySelector(".mv-badges"), mediaBadges(x));
  showBar(card.querySelector(".mv-bar"), x);
  card.querySelector(".mv-play-over").hidden = !nextToPlay(x);
  card.classList.toggle("selected", mediaKey(x) === media.open);
}

// A title as a row of the list.
function makeMediaRow() {
  const row = document.createElement("div");
  row.className = "mv-row";
  row.tabIndex = 0;
  row.innerHTML = `<span class="c-pic"><img loading="lazy" alt=""><span class="mv-bar"><span></span></span></span><span class="c-title"><span class="t"></span><span class="mv-badges"></span></span><span class="c-year"></span><span class="c-rating"></span><span class="c-votes"></span><span class="c-length"></span><span class="c-genres"></span><span class="c-quality"></span><span class="c-added"></span>`;
  row.onclick = (e) => (e.target.closest(".b.downloading") ? showTransfer(titleDownload(row.item)?.transfer) : openMediaDetail(row.item));
  row.ondblclick = () => play(row.item);
  row.onkeydown = (e) => void (e.key === "Enter" && (e.preventDefault(), openMediaDetail(row.item)));
  return row;
}

function showMediaRow(row, x) {
  putSrc(row.querySelector("img"), posterUrl(x));
  put(row.querySelector(".t"), "textContent", x.title);
  put(row, "title", `${mediaTooltip(x)}\nClick: details. Double-click: play`);
  putBadges(row.querySelector(".mv-badges"), mediaBadges(x));
  put(row.querySelector(".c-year"), "textContent", isShow(x) ? mediaMeta({ ...x, seasons: [], rating: null }, true).split(" · ")[0] : String(x.year ?? ""));
  put(row.querySelector(".c-rating"), "textContent", x.rating ? `★ ${x.rating.toFixed(1)}` : "–");
  put(row.querySelector(".c-votes"), "textContent", x.votes ? votesText(x.votes) : "");
  put(row.querySelector(".c-length"), "textContent", isShow(x) ? String(episodesOf(x).filter((e) => e.files.length).length) : runtime(x.minutes));
  put(row.querySelector(".c-genres"), "textContent", (x.genres ?? []).join(", "));
  put(row.querySelector(".c-quality"), "textContent", bestQuality(mediaFiles(x)));
  put(row.querySelector(".c-added"), "textContent", x.added ? fromNow(x.added) : "");
  put(row.querySelector(".c-added"), "title", x.added ? new Date(x.added).toLocaleString() : "");
  showBar(row.querySelector(".mv-bar"), x);
  row.classList.toggle("selected", mediaKey(x) === media.open);
}

// "Continue watching": a click goes on with it (a movie where it was left, a show's next episode).
function makeContinueCard() {
  const card = document.createElement("button");
  card.type = "button";
  card.className = "mv-card mv-going";
  card.innerHTML = `<div class="mv-poster"><img alt=""><span class="mv-bar"><span></span></span><span class="mv-play-over">${icon("play")}</span><span class="mv-dismiss" role="button" title="Take it off Continue watching (it's back once it's watched again)">${icon("close")}</span></div><span class="mv-title"></span><span class="mv-meta"></span>`;
  card.onclick = (e) => (e.target.closest(".mv-dismiss") ? dismissContinue(card.item) : playMedia(card.item.next.file));
  card.oncontextmenu = (e) => (e.preventDefault(), openMediaDetail(card.item.x));
  return card;
}

// × on a Continue watching card: off the row, till it's watched again (its time, then, is newer).
function dismissContinue({ x, next }) {
  (media.lib.dismissed ??= {})[mediaKey(x)] = next.at;
  renderMedia();
  api("api/media/dismiss", { method: "POST", body: JSON.stringify({ key: mediaKey(x), at: next.at }) }).catch((err) => say(`Couldn't take it off: ${err.message}`));
}

function showContinueCard(card, { x, next }) {
  putSrc(card.querySelector("img"), next.file.offline ? "" : `api/media/poster?path=${encodeURIComponent(next.file.path)}`);
  // The title's own picture under it, while the episode's is being made.
  const behind = posterUrl(x) ? `url("${posterUrl(x)}")` : "";
  put(card.querySelector(".mv-poster").style, "backgroundImage", behind);
  put(card.querySelector(".mv-title"), "textContent", x.title);
  const t = typeof next.file.watched === "number" ? next.file.watched : 0;
  put(card.querySelector(".mv-meta"), "textContent", next.episode ? episodeName(next.episode) : t ? `${Math.round(t / 60)} min in` : "");
  put(card, "title", `${x.title}${next.episode ? `\n${episodeName(next.episode)}` : ""}\nClick: play${t ? ` from ${Math.floor(t / 60)}:${String(Math.round(t % 60)).padStart(2, "0")}` : ""}. Right-click: details`);
  const minutes = x.minutes;
  const p = t && minutes ? Math.min(0.97, t / (minutes * 60)) : 0;
  card.querySelector(".mv-bar").hidden = !p;
  put(card.querySelector(".mv-bar > span").style, "width", `${Math.round(p * 100)}%`);
}

// One title's details: what it is, playing it, its files (a show's seasons and
// episodes), and its match. Shown again for the same title (the library
// reloaded: a download started or finished, a video watched), it's updated in
// place: its rows kept for their data (keyed), the scroll where it was, seasons
// open as they were, what's typed in the match's search kept.
function openMediaDetail(x) {
  const same = media.open === mediaKey(x) && !mediaDetail.hidden;
  media.open = mediaKey(x);
  media.openKey = x.key;
  mediaDetail.hidden = false;
  mediaView.classList.add("detail");
  for (const el of mediaView.querySelectorAll(".mv-card, .mv-row")) el.classList.toggle("selected", el.item && mediaKey(el.item) === media.open);
  const d = (sel) => mediaDetail.querySelector(sel);
  const poster = d(".mv-d-poster"), src = posterUrl(x);
  d(".mv-d-hero").classList.toggle("empty", !src || noPicture.has(src));
  putSrc(poster, src);
  put(d(".mv-d-title"), "textContent", x.title);
  put(d(".mv-d-facts"), "textContent", mediaMeta(x));
  put(d(".mv-d-genres"), "textContent", (x.genres ?? []).join(" \u00b7 "));

  const next = nextToPlay(x), playButton = d(".mv-d-play");
  playButton.hidden = !next;
  if (next) {
    const t = typeof next.file.watched === "number" ? next.file.watched : 0;
    const label = next.episode ? `${t ? "Resume" : "Play"} ${episodeName(next.episode)}` : t ? `Resume (${Math.round(t / 60)} min in)` : "Play";
    if (playButton.textContent !== label) (playButton.innerHTML = icon("play")), playButton.append(label);
    put(playButton, "title", next.file.path);
    playButton.onclick = () => playMedia(next.file);
  }
  const imdbButton = d(".mv-d-imdb");
  imdbButton.hidden = !x.imdb;
  if (!imdbButton.querySelector("svg")) imdbButton.insertAdjacentHTML("beforeend", icon("external-link"));
  imdbButton.onclick = () => api("api/open-url", { method: "POST", body: JSON.stringify({ url: `https://www.imdb.com/title/${x.imdb}/` }) }).catch((err) => say(err.message));

  showDetailFiles(x);

  // Its match: out of the way when it's sure.
  const from = `\u201c${x.parsed.title}${x.parsed.year ? ` (${x.parsed.year})` : ""}\u201d`;
  const fix = d(".mv-d-fix");
  put(d(".mv-d-fix summary"), "textContent", x.fixed ? "Picked by hand" : x.match === "sure" ? `Matched from ${from}. Not right?` : x.match === "guess" ? `A guess, from ${from}: is it right?` : `Not found in IMDb's titles, from ${from}`);
  d(".mv-d-again").hidden = !x.fixed;
  d(".mv-d-again").onclick = () => fixMedia(x, null);
  d(".mv-d-none").onclick = async (e) => (await asked(e.currentTarget, "Leave it out? Click again")) && fixMedia(x, 0);
  const search = d(".mv-d-search");
  search.oninput = () => {
    clearTimeout(search.timer);
    search.timer = setTimeout(() => findMediaTitles(x, search.value), 250);
  };
  if (same) return;
  fix.open = x.match !== "sure";
  search.value = "";
  d(".mv-d-results").replaceChildren();
  mediaDetail.scrollTop = 0;
}

// The details' files: a show's seasons (each opened or not), or a movie's copies.
function showDetailFiles(x) {
  const files = mediaDetail.querySelector(".mv-d-files");
  const mode = isShow(x) ? "show" : "movie";
  if (files.dataset.mode !== mode || files.dataset.title !== mediaKey(x)) {
    files.replaceChildren();
    files.dataset.mode = mode;
    files.dataset.title = mediaKey(x);
  }
  if (mode === "show") return keyed(files, x.seasons, { key: (s) => String(s.season), make: makeSeason, show: (el, s) => showSeason(el, x, s) });
  let head = files.querySelector(":scope > h4");
  if (!head) files.prepend((head = document.createElement("h4")));
  put(head, "textContent", x.files.length > 1 ? `${x.files.length} copies` : "File");
  keyed(files, x.files, { key: (f) => f.path, kind: (f) => (downloadOf(f) ? "downloading" : ""), make: makeFileRow, show: showFileRow });
}

// A season: its heading (a click opens or closes it), and its episodes when it's open. Those with
// episodes here start open, the rest closed: their episodes (none here) fetched when opened, and kept.
const seasonCache = new Map(); // "<show's id> <season>" -> its episodes (none of them here)

function makeSeason() {
  const el = document.createElement("div");
  el.className = "mv-season-wrap";
  el.innerHTML = `<button type="button" class="mv-season"><svg class="chev" viewBox="0 0 24 24"><path d="m9 18 6-6-6-6"/></svg><span class="name"></span><span class="hint"></span></button><div class="mv-season-eps"></div>`;
  el.firstElementChild.onclick = () => openSeason(el, el.firstElementChild.getAttribute("aria-expanded") !== "true");
  return el;
}

function showSeason(el, x, s) {
  el.show = x;
  const eps = s.episodes ?? seasonCache.get(`${x.id} ${s.season}`) ?? null;
  const total = eps?.length ?? s.total, have = (s.episodes ?? []).filter((e) => e.files.length).length;
  const h = el.firstElementChild;
  h.classList.toggle("none", !have);
  put(h.querySelector(".name"), "textContent", s.season === null ? "Episodes" : `Season ${s.season}`);
  put(h.querySelector(".hint"), "textContent", have ? `${have} of ${total} here` : `none of ${total} here`);
  openSeason(el, seasonOpen(x, s.season) ?? have > 0, false);
}

async function openSeason(el, open, remember = true) {
  const x = el.show, s = el.item, h = el.firstElementChild, box = el.lastElementChild;
  h.setAttribute("aria-expanded", String(open));
  if (remember) seasonOpen(x, s.season, open);
  if (!open) return box.replaceChildren();
  const cached = `${x.id} ${s.season}`;
  let eps = s.episodes ?? seasonCache.get(cached);
  if (!eps) {
    if (!box.querySelector(".mv-loading")) box.replaceChildren(Object.assign(document.createElement("p"), { className: "hint mv-loading", textContent: "Its episodes\u2026" }));
    eps = await api(`api/media/season?id=${x.id}&season=${s.season}`).catch(() => null);
    if (!eps) return;
    seasonCache.set(cached, eps);
    if (!el.isConnected || h.getAttribute("aria-expanded") !== "true") return;
  }
  box.querySelector(".mv-loading")?.remove();
  keyed(box, eps, { key: (e) => String(e.episode), kind: episodeKind, make: makeEpisodeRow, show: (row, e) => showEpisodeRow(row, el.show, e) });
}

// An episode's file here (one that plays first), if any.
const episodeFile = (e) => e.files.find(playable) ?? e.files.find((g) => !g.offline) ?? e.files[0];
const episodeKind = (e) => (!episodeFile(e) ? "missing" : downloadOf(episodeFile(e)) ? "downloading" : "here");

// A missing episode's link: the download search engine (phil's Preferences) for
// "<show> S01E01", in the browser. Null when there's none set.
function searchLink(x, e) {
  const url = media.lib?.searchUrl;
  if (!url || e.season == null || e.episode == null) return null;
  const query = `${x.title} S${String(e.season).padStart(2, "0")}E${String(e.episode).padStart(2, "0")}`;
  const page = url.includes("%s") ? url.replaceAll("%s", encodeURIComponent(query)) : url + encodeURIComponent(query);
  const b = Object.assign(document.createElement("button"), { type: "button", className: "icon mv-ep-search", title: `Search for \u201c${query}\u201d\n${new URL(page).host}` });
  b.innerHTML = icon("link");
  b.onclick = (ev) => {
    ev.stopPropagation();
    api("api/open-url", { method: "POST", body: JSON.stringify({ url: page }) }).catch((err) => say(err.message));
  };
  return b;
}

// A season opened or closed in a show's details (its key, the season): kept while mediaview is open.
const openSeasons = new Map();
function seasonOpen(x, season, open) {
  const key = `${mediaKey(x)} ${season}`;
  if (open === undefined) return openSeasons.get(key);
  openSeasons.set(key, open);
}

// An episode in a show's details: its number, title and rating, and whether it's here (watched,
// started, being downloaded), or a search link for it when it isn't. (row.f: its file.)
function makeEpisodeRow() {
  const row = document.createElement("div");
  row.className = "mv-ep";
  row.innerHTML = `<span class="mv-ep-n"><span class="n"></span>${icon("play", "p")}</span><span class="mv-ep-title"></span><span class="mv-ep-rating"></span><span class="mv-ep-state"></span>`;
  row.onclick = () => {
    if (row.f && downloadOf(row.f)) showTransfer(downloadOf(row.f).transfer);
    else if (row.f && playable(row.f)) playMedia(row.f);
  };
  row.oncontextmenu = (ev) => row.f && (ev.preventDefault(), showMediaFile(row.f));
  return row;
}

function showEpisodeRow(row, x, e) {
  const f = (row.f = episodeFile(e));
  row.classList.toggle("missing", !f);
  row.classList.toggle("offline", !!f?.offline);
  put(row.querySelector(".n"), "textContent", String(e.episode ?? ""));
  put(row.querySelector(".mv-ep-title"), "textContent", e.title ?? (f ? f.path.split("/").pop() : ""));
  put(row.querySelector(".mv-ep-rating"), "textContent", e.rating ? `\u2605 ${e.rating.toFixed(1)}` : "");
  if (!f) {
    put(row, "title", "Not here");
    if (!row.querySelector(".mv-ep-search")) {
      const search = searchLink(x, e);
      if (search) row.querySelector(".mv-ep-state").replaceWith(search);
    }
    return;
  }
  if (downloadOf(f)) { // being downloaded: how far, not played yet
    row.classList.add("downloading");
    row.dataset.dl = f.path;
    return showEpisodeDownload(row, f);
  }
  const state = f.offline ? "\u23cf" : f.watched === "done" ? "\u2713" : typeof f.watched === "number" ? "\u25d0" : "";
  put(row.querySelector(".mv-ep-state"), "textContent", state);
  put(row.querySelector(".mv-ep-state"), "title", { "\u23cf": "Its drive isn't there", "\u2713": "Watched", "\u25d0": "Started" }[state] ?? "");
  put(row, "title", `${f.path}\n${[f.quality, f.source, formatSize(f.size)].filter(Boolean).join(" \u00b7 ")}${f.offline ? "\nIts drive isn't there" : "\nClick: play. Right-click: show it in its folder"}`);
}

function showEpisodeDownload(row, f) {
  const d = downloadOf(f);
  if (!d) return;
  put(row.querySelector(".mv-ep-state"), "textContent", `${Math.floor((d.progress ?? 0) * 100)}%`);
  put(row, "title", `${f.path}\n${downloadText(d)}\nClick: in phil's Transfers. Right-click: show it in its folder`);
}

// A movie's copy: its quality, size and name; play it, or show it in its folder (or how far it's downloaded).
function makeFileRow(f) {
  const row = document.createElement("div");
  row.className = "mv-file";
  row.innerHTML = `<div class="mv-f-main"><span class="mv-f-what"></span><span class="mv-f-name"></span></div><button type="button" class="icon mv-f-play" title="Play">${icon("play")}</button><button type="button" class="icon mv-f-show">${icon("folder-open")}</button>`;
  if (downloadOf(f)) { // (made again when that changes: its kind)
    row.classList.add("downloading");
    row.dataset.dl = f.path;
    row.querySelector(".mv-f-main").insertAdjacentHTML("beforeend", `<span class="mv-f-dl" title="Click: in phil's Transfers"><span class="mv-bar dl"><span></span></span><span class="t"></span></span>`);
    row.querySelector(".mv-f-dl").onclick = () => showTransfer(downloadOf(row.item)?.transfer);
  }
  row.querySelector(".mv-f-play").onclick = () => playMedia(row.item);
  row.querySelector(".mv-f-show").onclick = () => showMediaFile(row.item);
  return row;
}

function showFileRow(row, f) {
  row.classList.toggle("offline", !!f.offline);
  put(row.querySelector(".mv-f-what"), "textContent", [f.quality, f.source, formatSize(f.size), f.watched === "done" ? "watched" : typeof f.watched === "number" ? `${Math.round(f.watched / 60)} min in` : "", f.offline ? "its drive isn't there" : ""].filter(Boolean).join(" \u00b7 "));
  put(row.querySelector(".mv-f-name"), "textContent", f.path.split("/").pop());
  put(row.querySelector(".mv-f-name"), "title", f.path);
  row.querySelector(".mv-f-play").disabled = row.querySelector(".mv-f-show").disabled = !!f.offline;
  put(row.querySelector(".mv-f-show"), "title", `Show it in its folder:\n${f.path.slice(0, f.path.lastIndexOf("/")) || "/"}${f.offline ? "\n(its drive isn't there)" : ""}`);
  showFileDownload(row, f);
}

function showFileDownload(row, f) {
  const d = downloadOf(f);
  if (!d) return;
  row.querySelector(".mv-f-play").disabled = true;
  put(row.querySelector(".mv-f-play"), "title", "Not till it's downloaded");
  put(row.querySelector(".mv-f-dl .mv-bar > span").style, "width", `${Math.round((d.progress ?? 0) * 100)}%`);
  put(row.querySelector(".mv-f-dl .t"), "textContent", downloadText(d));
}

// How far each video being downloaded into the media folders is, as it goes
// (the server, every second or so): bars updated where they are; one started
// or finished: the library again (a new title, or its picture now it's done).
function onDownloads(items) {
  const next = new Map(items.map((i) => [i.path, i]));
  const before = new Set(media.lib?.downloads ?? []);
  media.dl = next;
  if (!media.lib) return;
  if (before.size !== next.size || [...next.keys()].some((p) => !before.has(p))) return void loadMedia();
  renderMedia();
  for (const row of mediaDetail.querySelectorAll("[data-dl]")) {
    const f = { path: row.dataset.dl };
    row.classList.contains("mv-ep") ? showEpisodeDownload(row, f) : showFileDownload(row, f);
  }
}

function closeMediaDetail() {
  media.open = media.openKey = null;
  mediaDetail.hidden = true;
  mediaView.classList.remove("detail");
  for (const el of mediaView.querySelectorAll(".selected")) el.classList.remove("selected");
}

async function findMediaTitles(x, text) {
  const box = mediaDetail.querySelector(".mv-d-results");
  if (!text.trim()) return box.replaceChildren();
  const found = await api(`api/media/search?q=${encodeURIComponent(text)}`).catch(() => []);
  if (mediaDetail.querySelector(".mv-d-search").value !== text) return; // typed on
  const kinds = { movie: "movie", tvMovie: "TV movie", tvSeries: "TV series", tvMiniSeries: "miniseries", tvSpecial: "TV special", video: "video" };
  box.replaceChildren(...found.map((t) => {
    const b = Object.assign(document.createElement("button"), { type: "button", className: "mv-result" });
    b.append(Object.assign(document.createElement("span"), { textContent: `${t.title}${t.year ? ` (${t.year})` : ""}` }),
      Object.assign(document.createElement("span"), { className: "hint", textContent: [kinds[t.type] ?? t.type, t.rating ? `★ ${t.rating.toFixed(1)}` : "", t.votes ? `${votesText(t.votes)} votes` : ""].filter(Boolean).join(" · ") }));
    b.onclick = () => fixMedia(x, t.id);
    return b;
  }));
  if (!found.length) box.append(Object.assign(document.createElement("p"), { className: "hint", textContent: "Nothing called that." }));
}

// What the files named as `x` was are, by hand: an IMDb id, 0 (none: left out), null (matched again).
async function fixMedia(x, id) {
  try {
    await api("api/media/fix", { method: "PUT", body: JSON.stringify({ key: x.key, id }) });
  } catch (err) {
    return say(`Couldn't save it: ${err.message}`);
  }
  media.open = id ? `tt${id}` : null;
  if (!id) closeMediaDetail();
  loadMedia();
}

// ---------------------------------------------------------------- playing, and the files' folders

// A video plays in videoplayer, shown over this page; closed, what was watched shows.
const player = $("#player");
let focusBeforePlayer = null;

function playMedia(f) {
  if (f.offline) return;
  // In videoplayer's own window (mpv), over this one as if it were in it (kit.js openOver);
  // closed, what was watched shows. In a browser (--browser): here.
  const over = openOver("videoplayer", { file: f.path });
  if (over) return void over.then(() => loadMedia());
  focusBeforePlayer = document.activeElement;
  const src = appUrl("videoplayer", { file: f.path });
  const frame = Object.assign(document.createElement("iframe"), { src, title: "videoplayer", allow: "fullscreen" });
  frame.dataset.embed = embedOf(src);
  player.replaceChildren(frame);
  player.hidden = false;
  frame.focus();
}

function closePlayer() {
  if (player.hidden) return;
  player.hidden = true;
  player.replaceChildren();
  (focusBeforePlayer?.isConnected ? focusBeforePlayer : $(".mv-filter")).focus({ preventScroll: true });
  loadMedia(); // (what was watched, and how far)
}

// The player says it's ready (kit.js ready()): it gets the keyboard; or it closes.
addEventListener("message", (e) => {
  const frame = player.querySelector("iframe");
  if (!frame || e.origin !== location.origin || e.data?.embed !== frame.dataset.embed) return;
  if (e.data?.engine === "ready") {
    frame.focus();
    frame.contentWindow.focus();
    frame.contentWindow.postMessage({ engine: "focus" }, "*");
  } else if (e.data?.engine === "close") closePlayer();
});

// A download in phil's Transfers view (its pause, stop, and delete): in phil, the
// window this is shown in (it closes this); on its own, a phil window.
function showTransfer(transfer) {
  if (!transfer) return;
  if (embedded) return tellParent({ app: "mediaview", transfer });
  api("api/show-transfer", { method: "POST", body: JSON.stringify({ transfer }) }).catch((err) => say(err.message));
}

// A file in its folder: in phil, the window this is shown in (it closes this);
// on its own, a phil window.
function showMediaFile(f) {
  if (f.offline) return;
  if (embedded) return tellParent({ app: "mediaview", show: f.path });
  api("api/show", { method: "POST", body: JSON.stringify({ path: f.path }) }).catch((err) => say(err.message));
}

// Esc: the details close, then the view (back to phil, or the window).
addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || e.defaultPrevented) return;
  if (document.activeElement?.matches?.(".mv-d-search, .mv-filter") && document.activeElement.value) return; // (clears it)
  e.preventDefault();
  mediaDetail.hidden ? closeWindow() : closeMediaDetail();
});
// Phil asks it to close (Esc while phil still had the keyboard): the player first, then the details.
onCloseRequest(() => {
  if (!player.hidden) return player.querySelector("iframe")?.contentWindow.postMessage({ engine: "close-request" }, "*");
  mediaDetail.hidden ? closeWindow() : closeMediaDetail();
});

// IMDb's datasets being downloaded: how far, as it goes.
const events = new EventSource("api/media/events");
events.onmessage = (e) => onMediaStatus(JSON.parse(e.data));
events.addEventListener("downloads", (e) => onDownloads(JSON.parse(e.data).items));

await loadMedia();
shown();
