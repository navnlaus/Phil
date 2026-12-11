// browser's server: its history, bookmarks, settings (store.js: PostgreSQL), ad blocking's lists
// (adblock.js), and what the page can't do itself (a file opened, a window, a file chosen).
// Runs in the engine's server worker (engine/server.js). A private window's page says
// so (?private=1 on what it asks): nothing it does is kept.
//
//   GET    /api/state               {settings, engines, bookmarks, zoom, adblock: {filters, cosmetic}, unblocked: {file, hosts}, incognito}
//   POST   /api/app-window         {url, profile}: the page in a window of its own (Chromium's: fast, no browser around it)
//   GET|PUT /api/engine-settings    {sharedTextures, webgpu, chromiumFlags}: salir's, from its next start
//   PUT    /api/settings            {key: value}: changed; the settings
//   POST   /api/visit               {url, title, typed}: a page visited
//   POST   /api/title               {url, title}: its title, as it came
//   GET    /api/history?q=&before=  {visits}: the newest first
//   DELETE /api/history?url= | ?since=   a page forgotten, or the visits since then (ms; 0: all)
//   GET    /api/suggest?q=          {pages, bookmarks, searches}: for the address bar
//   POST   /api/bookmarks           {parent, title, url, folder}: {id}; PUT ?id= changed; DELETE ?id=
//   PUT    /api/zoom                {host, level}: a site's zoom
//   GET    /api/userscripts         {dir, scripts}; POST {file, enabled} | {create: name} | {edit: file} | {folder: true} (userscripts.js)
//   POST   /api/unblocked           {host, on}: the site left as it is (the shield off: nothing blocked, none of
//                                    salir's scripts in its pages), or not; every window told ({unblocked: hosts})
//   POST   /api/download            a web view's download message: kept, and shown in phil's Transfers
//   GET    /api/load                {at, cpu, mem, gpu, procs}: the system's load (load.js), each rate since the last asked
//   GET    /api/load/service?unit=&user=   a systemd service; POST {unit, user, action}; GET /api/load/service-log;
//                                    POST /api/load/uninstall {package, go}; POST /api/sudo {password} (services.js)
//   GET    /api/load/process?pid=   one process in full; POST /api/load/note {match, title, text, index?}: your note on one (processes.js)
//   GET    /api/downloads           {downloads}; DELETE: the finished ones forgotten
//   POST   /api/open                {path}: a file, in its program; {path, folder: true}: its folder, in phil
//   POST   /api/choose              {mode: open | multiple | folder | save, name}: {paths} (phil's chooser)
//   POST   /api/window              {private, url}: a new window (this engine's)
//   GET    /api/print-path?title=   where a page printed (to a PDF) goes
//   POST   /api/import-brave        Brave's bookmarks and history taken in: {bookmarks, pages}
//   POST   /api/playlist            {url}: a YouTube video added to today's (what's known of it found out after)
//   GET    /api/playlist?day=       {days: [{day, count}], day, videos}: a day's (the latest's if none)
//   DELETE /api/playlist?day=&video=
//   POST   /api/playlist/watched    {video, watched}; GET /api/playlist/unwatched?limit=: the latest not watched
//   (A change to the playlist to every window: {playlist: {day}} on /api/events.)
//   GET    /api/events              (server-sent) addresses to open in a new tab (`browser URL` with a window open)
//   POST   /api/focused             {id}: this window was the one last used
//   POST   /api/save-video          {url, referrer, title, window}: a stream saved as one MP4 (yt-dlp: its
//                                    best quality, as the player asked for it; else ffmpeg)
//   POST   /api/save-page-video     {page, window}: what plays on a page saved (yt-dlp)
//   POST   /api/job-cancel          {id}: one of those stopped
//   (Their progress to the window that asked: {job} on /api/events.)
import { dirname, join } from "@std/path";
import { httpError, json } from "../../engine/http.js";
import { engineCommand } from "../../engine/instance.js";
import { adblockPaths, refreshAdblock } from "./adblock.js";
import { readBrave } from "./brave.js";
import { have, saveStream, saveWithYtdlp, stop } from "./videosave.js";
import { fullInfo, quickInfo, today, youtubeVideo } from "./playlist.js";
import { BrowserStore, SEARCH_ENGINES } from "./store.js";
import { createNotifier, focusWindow, raiseWindow, windowAtPointer } from "./notifications.js";
import { hypr, hyprJson } from "./hyprland.js";
import { createLoad } from "./load.js";
import { createUserscripts } from "./userscripts.js";
import * as sessions from "./sessions.js";
import { buildInfo } from "../../engine/version.js";
import { engineSettings, setEngineSettings } from "../../engine/engine-settings.js";
import * as passwords from "./passwords.js";
import { bravePasswords } from "./brave.js";
import { processDetails, saveYourNotes, yourNotes } from "./processes.js";
import { serviceAction, serviceInfo, serviceLog, uninstallPackage } from "./services.js";
import { sudoPassword } from "../phil/sudo.js";

export const UI_DIR = new URL("./ui/", import.meta.url);

const AGENT = "phil-browser";
const MAX_TABS = 2000; // a window's tabs kept (200 once: the rest of a big window's weren't opened again, nothing said)

const home = () => Deno.env.get("HOME") ?? "/";
const cacheDir = () => join(Deno.env.get("XDG_CACHE_HOME") || join(home(), ".cache"), "phil", "browser");
const runtimeDir = () => join(Deno.env.get("XDG_RUNTIME_DIR") || "/tmp", "phil");

export function createServer({ profile = {}, open = null, float = null, appWindow = null, restart = null }) {
  const incognito = !!profile.incognito;
  // (Its store: PostgreSQL's, every engine's at once (no locks: store.js); an incognito engine's
  // its own, in memory, dropped with it.)
  const store = new BrowserStore({ memory: incognito });
  const kept = !incognito;
  // (DuckDB's data (before) another engine's still: taken in once it's let go.)
  if (kept && !store.fromDuckDB()) {
    const again = setInterval(() => store.fromDuckDB() && clearInterval(again), 15_000);
  }
  // Ad blocking's lists and scriptlets (adblock.js), fetched again weekly, in the background.
  const adblock = adblockPaths(cacheDir());
  // (What web pages are told the browser is: what it is, Chromium on Linux, salir's own, the same
  // in every frame, worker and request. Not another's: DevTools' override reached a tab's own
  // page only, its frames of other sites (a captcha's, Cloudflare's) saying otherwise, and a
  // browser that says two things is a bot to them; nor could the rest say it: its fonts, GPU,
  // codecs are Linux's.)
  // The sites left as they are (the shield turned off), for salir: a file of their hosts.
  const unblockedFile = join(dirname(adblock.cosmetic), "unblocked.json");
  // (A private window's: this engine's while it runs, not kept: the store's would say where it had been.)
  const privateUnblocked = new Set();
  const unblockedNow = () => [...new Set([...store.unblockedSites(), ...privateUnblocked])].sort();
  const writeUnblocked = () => Deno.mkdir(dirname(unblockedFile), { recursive: true }).then(() => Deno.writeTextFile(unblockedFile, JSON.stringify(unblockedNow())));
  try {
    Deno.mkdirSync(dirname(unblockedFile), { recursive: true });
    Deno.writeTextFileSync(unblockedFile, JSON.stringify(store.unblockedSites()));
  } catch (err) {
    console.error(`browser: ${unblockedFile}: ${err.message}`);
  }
  const freshLists = () => refreshAdblock(cacheDir()).catch((err) => console.error(`browser: ad blocking's lists weren't fetched (${err.message})`));
  freshLists();
  setInterval(freshLists, 86_400_000); // (an engine left running for weeks: looked at daily, fetched when a week old)

  // Windows listening for addresses to open (server-sent events), and the one last used.
  const windows = new Map(); // id -> {send, focused, private, title, address (Hyprland's, once it's been the one used)}
  let dragTarget = null; // (the window a tab's dragged over, out of its own: tab-over)

  // A tab dragged out of a window: a small window of its own (tab-float.html, the engine's float)
  // following the pointer, as Brave's do: Hyprland's rule for it (floating, pinned, unfocused,
  // bare), its place set as the pointer moves (Hyprland's socket, each 8 ms), till the drag's over.
  let floating = null; // {f, grab: [x, y], send, address}
  const FLOAT_RULE = `eval hl.window_rule({ name = "phil-tab-drag", match = { class = "^phil-tab-drag$" }, float = true, pin = true, no_focus = true, no_initial_focus = true, no_shadow = true, no_blur = true, no_anim = true, border_size = 0, rounding = 0 })`;
  async function startFloat({ title, icon, grab, label }) {
    if (floating || !float) return;
    const me = (floating = { f: crypto.randomUUID(), grab: grab ?? [20, 15], send: null, address: null });
    await hypr(FLOAT_RULE);
    float({ app: "browser", path: "/ui/tab-float.html", params: { f: me.f, title: String(title ?? "").slice(0, 200), icon: String(icon ?? "").slice(0, 4000), label: label ?? "New window" }, width: 260, height: 70 });
    let last = "";
    while (floating === me) {
      const c = await hyprJson("cursorpos");
      if (!me.address) {
        const w = (await hyprJson("clients"))?.find((c) => c.class === "phil-tab-drag");
        if (w) me.address = w.address;
      }
      const at = c && `${Math.round(c.x - me.grab[0])},${Math.round(c.y - me.grab[1])}`;
      if (me.address && at && at !== last && floating === me) {
        last = at;
        const [x, y] = at.split(",");
        await hypr(`dispatch hl.dsp.window.move({ window = "address:${me.address}", x = ${x}, y = ${y} })`);
      }
      await new Promise((r) => setTimeout(r, 8));
    }
  }
  function endFloat() {
    const me = floating;
    floating = null;
    me?.send?.({ close: true }); // (its page not there yet: closed as it comes, float-events)
  }
  // A change to the playlist, to every window.
  const load = createLoad();
  const notifier = createNotifier({ cacheDir: cacheDir() });
  // Userscripts (userscripts.js): the ones switched on put together for salir; a change, every window told.
  const userscripts = createUserscripts({
    settings: () => store.settings(), setSettings: (c) => store.setSettings(c), cacheDir: dirname(adblock.cosmetic),
    // (reload: the changed scripts' patterns: their pages loaded again, with them as they are now)
    onChange: (changed = []) => windows.forEach((w) => w.send({ userscripts: true, reload: changed })),
  });
  const ollama = () => (Deno.env.get("OLLAMA_HOST") ? (/^https?:/.test(Deno.env.get("OLLAMA_HOST")) ? Deno.env.get("OLLAMA_HOST") : `http://${Deno.env.get("OLLAMA_HOST")}`) : "http://127.0.0.1:11434").replace(/\/$/, "");
  let youtubeClaim = null, youtubeError = null; // (the playlist on YouTube: who's syncing it, how it went)
  // (Videos added before their move to the top was sure (YouTube's answer: 2): all put in order once.)
  if (!incognito && kept && store.settings().youtubeOrderedAs !== 2) store.setSettings({ youtubeOrdered: false, youtubeOrderedAs: 2 });
  // Its changes told every engine's windows: its own, and the others' (PostgreSQL's NOTIFY on
  // "browser", heard twice a second: another engine's change to the playlist, the sites left as
  // they are, shown here as at once there).
  const ENGINE = `${Deno.pid}`;
  const tellEngines = (m) => kept && (() => {
    try {
      store.db.notify("browser", JSON.stringify({ from: ENGINE, ...m }));
    } catch { /* the server's gone: only here */ }
  })();
  if (kept) {
    store.db.listen("browser", (payload) => {
      const m = JSON.parse(payload);
      if (m.from === ENGINE) return;
      if (m.playlist) for (const w of windows.values()) w.send({ playlist: m.playlist });
      if (m.unblocked) {
        writeUnblocked().catch(() => {});
        for (const w of windows.values()) w.send({ unblocked: unblockedNow() });
      }
    });
    setInterval(() => {
      try {
        store.db.poll();
      } catch { /* the server's gone a moment */ }
    }, 500);
  }
  const toldPlaylist = (m) => {
    for (const w of windows.values()) w.send({ playlist: m });
    tellEngines({ playlist: m });
  };
  // A window gone: its tabs forgotten if it was closed on its own (others still open a moment
  // later); kept if it was the last (the browser closed, or the session ending: all at once).
  let exiting = false; // (Exit: the windows closing, their tabs all kept)
  // (Exit, restart: what's kept saved at once: the window asking's tabs, as they are now; the
  // others', as they last said, 2 s at most ago.)
  const release = async (req) => {
    const b = await req.json().catch(() => ({}));
    exiting = true;
    if (kept && b.window && Array.isArray(b.tabs)) store.saveSession(String(b.window), b.tabs.slice(0, MAX_TABS).map((t) => ({ url: String(t.url ?? ""), title: String(t.title ?? "") })), Number(b.here) || 0, b.ai ?? null);
    if (kept) store.forgetSessionsBut([...windows].filter(([, w]) => !w.private).map(([id]) => id));
  };
  const restoring = new Map(); // a saved session opened, decrypted, for its window to take: id -> its data
  const windowGone = (id) => {
    if (!windows.delete(id)) return;
    if (exiting) return void (windows.size || (exiting = false));
    setTimeout(() => {
      try {
        if ([...windows.values()].some((w) => !w.private)) store.forgetSession(id);
      } catch { /* the database gone a moment: kept, then */ }
    }, 3000);
  };
  const started = new Map(); // a download's id -> when it began
  // A download's row kept as its state changes, and every 5 s as it goes on: not at each progress
  // message (four a second each, a write the database waits to have on disk, on the thread every app's server shares).
  const keptDownloads = new Map(); // id -> {state, at}
  const keepDownload = (d) => {
    const was = keptDownloads.get(d.id), over = ["complete", "interrupted", "canceled"].includes(d.state);
    if (was?.state === d.state && !over && Date.now() - was.at < 5000) return;
    if (over) keptDownloads.delete(d.id);
    else keptDownloads.set(d.id, { state: d.state, at: Date.now() });
    store.download(d);
  };
  // Videos being saved (videosave.js), by id; and whether their programs are here.
  const jobs = new Map();
  const tools = Promise.all([have("ffmpeg"), have("yt-dlp")]).then(([ffmpeg, ytdlp]) => ({ ffmpeg, ytdlp }));
  // (The browser's cookies, for yt-dlp: a logged-in page's video. Not a private window's.)
  const cookiesDir = join(Deno.env.get("XDG_STATE_HOME") || join(home(), ".local/state"), "phil", "salir", "web-default");
  const jobChanged = (window, priv) => (j) => {
    const d = { id: j.id, url: j.url, name: j.name, path: j.path, received: j.received, total: j.total, speed: j.speed, state: j.state, error: j.error, started: j.started };
    windows.get(window)?.send({ job: d });
    if (!priv) keepDownload({ ...d, id: `job:${j.id}` });
    report({ ...d, id: `job:${j.id}`, pid: j.child?.pid, stoppable: true }, priv);
    if (["complete", "interrupted", "canceled"].includes(j.state)) setTimeout(() => jobs.delete(j.id), 60_000);
  };

  return {
    // (A request that took over a second: logged, its route and how long.)
    async handle(req, url) {
      const started = performance.now();
      try {
        return await this.route(req, url);
      } finally {
        const ms = performance.now() - started;
        if (ms > 1000 && !/^\/api\/(events|float-events|sudo|save-video)/.test(url.pathname)) console.error(`browser: ${req.method} ${url.pathname} took ${Math.round(ms)} ms`);
      }
    },
    async route(req, url) {
      const route = `${req.method} ${url.pathname}`;
      const priv = incognito || url.searchParams.get("private") === "1";
      const body = () => req.json();
      switch (route) {
        case "GET /api/state":
          return json({
            settings: store.settings(), engines: SEARCH_ENGINES, unblocked: { file: unblockedFile, hosts: unblockedNow() }, userscripts: await userscripts.ready.then(() => userscripts.file), notifications: priv ? {} : store.notificationDecisions(), bookmarks: store.bookmarks(), zoom: store.zoomLevels(),
            adblock: await exists(adblock.filters) && await exists(adblock.cosmetic) ? adblock : null, incognito, kept, tools: await tools,
            downloadsDir: await Deno.mkdir(join(home(), "Downloads"), { recursive: true }).then(() => join(home(), "Downloads"), () => join(home(), "Downloads")), // (phil's download manager's, too)
          });
        case "PUT /api/settings":
          return json(store.setSettings(await body()));
        // The engine's (engine-settings.js: WebGPU, Chromium's switches, frames on the GPU): salir's,
        // taken from its next start.
        case "GET /api/engine-settings":
          return json(await engineSettings());
        case "PUT /api/engine-settings":
          return json(await setEngineSettings(await body()));
        case "POST /api/visit": {
          const { url: page, title, typed } = await body();
          if (!priv) {
            store.visit(String(page), title ? String(title) : null, { typed: !!typed });
          }
          return json({ ok: true });
        }
        case "POST /api/title": {
          const { url: page, title } = await body();
          if (!priv) store.title(String(page), String(title ?? ""));
          return json({ ok: true });
        }
        case "GET /api/history": {
          const before = url.searchParams.get("before");
          return json({ visits: store.history({ q: url.searchParams.get("q") ?? "", before: before ? Number(before) : null }) });
        }
        case "DELETE /api/history": {
          const since = url.searchParams.get("since");
          store.forget({ url: url.searchParams.get("url"), since: since !== null ? Number(since) : null });
          return json({ ok: true });
        }
        case "GET /api/suggest": {
          const q = (url.searchParams.get("q") ?? "").trim();
          // (?part=local, searches: one or the other; the page asks for each, its own not waiting on the search engine's.)
          const part = url.searchParams.get("part");
          const bookmarks = q && part !== "searches" ? store.bookmarks().filter((b) => !b.folder && `${b.title} ${b.url}`.toLowerCase().includes(q.toLowerCase())).slice(0, 4) : [];
          const searches = q && part !== "local" && store.settings().suggest && !priv ? await searchSuggestions(q) : [];
          return json({ pages: part !== "searches" ? store.matches(q) : [], bookmarks, searches });
        }
        case "POST /api/bookmarks":
          return json({ id: store.addBookmark(await body()), bookmarks: store.bookmarks() });
        case "PUT /api/bookmarks":
          store.updateBookmark(Number(url.searchParams.get("id")), await body());
          return json({ bookmarks: store.bookmarks() });
        case "DELETE /api/bookmarks":
          store.removeBookmark(Number(url.searchParams.get("id")));
          return json({ bookmarks: store.bookmarks() });
        case "PUT /api/zoom": {
          const { host, level } = await body();
          if (!priv) store.setZoom(String(host ?? ""), Number(level) || 0);
          return json({ ok: true });
        }
        case "POST /api/download": {
          const d = await body();
          const key = `${d.window ?? ""}:${d.id}`;
          if (!started.has(key)) started.set(key, Date.now());
          if (!priv) keepDownload({ ...d, id: key, started: started.get(key) });
          await report({ ...d, id: key, started: started.get(key) }, priv);
          if (["complete", "interrupted", "canceled"].includes(d.state)) setTimeout(() => started.delete(key), 60_000); // (over: not kept for good)
          return json({ ok: true });
        }
        case "POST /api/save-video": {
          const { url: video, referrer, title, window, userAgent } = await body();
          const t = await tools;
          if (!t.ytdlp && !t.ffmpeg) throw httpError(501, "neither yt-dlp nor ffmpeg is installed (pacman -S yt-dlp)");
          // (yt-dlp: the best quality of a stream's, its pieces whatever they're named; asked for
          // as the page's player asks: its frame the referrer, the browser's agent, languages, cookies.)
          const languages = "en-US,en;q=0.9"; // (as the browser asks: salir's)
          const cookies = priv || !(await exists(join(cookiesDir, "Cookies"))) ? null : cookiesDir;
          const j = t.ytdlp
            ? await saveWithYtdlp(String(video), { cookies, referrer, userAgent: userAgent ? String(userAgent) : undefined, languages, title, onChange: jobChanged(window, priv) })
            : await saveStream(String(video), { title, referrer, userAgent: userAgent ? String(userAgent) : undefined, onChange: jobChanged(window, priv) });
          jobs.set(j.id, j);
          return json({ id: j.id });
        }
        case "POST /api/save-page-video": {
          const { page: at, window } = await body();
          if (!(await tools).ytdlp) throw httpError(501, "yt-dlp isn't installed (pacman -S yt-dlp)");
          const j = await saveWithYtdlp(String(at), { cookies: priv || !(await exists(join(cookiesDir, "Cookies"))) ? null : cookiesDir, onChange: jobChanged(window, priv) });
          jobs.set(j.id, j);
          return json({ id: j.id });
        }
        case "POST /api/job-cancel":
          stop(jobs.get((await body()).id));
          return json({ ok: true });
        case "POST /api/playlist": {
          const { url: at } = await body();
          const video = youtubeVideo(String(at ?? ""));
          if (!video) throw httpError(400, "not a YouTube video's address");
          const day = today();
          store.addToPlaylist({ day, video, url: `https://www.youtube.com/watch?v=${video}` });
          const told = () => toldPlaylist({ day, video });
          told();
          // (What's known of it, found out: its title at once, the rest by yt-dlp.)
          (async () => {
            store.setPlaylistInfo(video, await quickInfo(video).catch(() => ({})));
            told();
            if ((await tools).ytdlp) store.setPlaylistInfo(video, await fullInfo(video).catch(() => ({}))), told();
          })().catch((err) => console.error(`browser: the playlist's ${video}: ${err.message}`)); // (the database gone a moment: not the engine with it)
          return json({ day, video });
        }
        case "POST /api/playlist/watched": {
          // {video, watched}: marked so (its check; played to its end, or skipped, in the playlist's player).
          const { video, watched } = await body();
          store.setWatched(String(video), !!watched);
          toldPlaylist({ video });
          return json({ ok: true });
        }
        case "GET /api/playlist/unwatched":
          return json({ videos: store.unwatched(Number(url.searchParams.get("limit")) || 3) });
        case "POST /api/client-log": { // {failed: [{path, at, after, error}]}: a window's requests that failed, logged
          for (const f of ((await body()).failed ?? []).slice(0, 50)) console.error(`browser: a window's request failed: ${f.path} at ${f.at}, after ${f.after} ms: ${f.error}`);
          return json({ ok: true });
        }
        // Saved logins (passwords.js): normal windows' only (not a private one's, not incognito's).
        case "GET /api/passwords": { // ?origin=: its logins' usernames; none: every login (no passwords)
          const origin = url.searchParams.get("origin");
          if (origin) return json({ usernames: store.passwordsFor(origin) });
          return json({ logins: store.allPasswords() });
        }
        case "POST /api/passwords": { // {origin, username, password}: kept (sealed), or the username's replaced
          if (priv) throw httpError(403, "a private window's logins aren't kept");
          const b = await body();
          const origin = passwords.originOf(String(b.origin ?? ""));
          if (!origin || !b.password) throw httpError(400, "a site and a password are needed");
          store.savePassword(origin, String(b.username ?? ""), await passwords.seal(String(b.password)));
          return json({ ok: true });
        }
        case "POST /api/passwords/reveal": { // {origin, username}: its password (to fill in)
          if (priv) throw httpError(403, "not in a private window");
          const b = await body();
          const sealed = store.sealedPassword(String(b.origin ?? ""), String(b.username ?? ""));
          if (!sealed) throw httpError(404, "no such login");
          return json({ password: await passwords.open(sealed) });
        }
        case "DELETE /api/passwords":
          store.deletePassword(url.searchParams.get("origin") ?? "", url.searchParams.get("username") ?? "");
          return json({ ok: true });
        case "POST /api/passwords/import-brave": { // Brave's saved logins, sealed here: {imported, skipped}
          if (priv) throw httpError(403, "not in a private window");
          let imported = 0, skipped = 0;
          for (const l of await bravePasswords()) {
            const origin = passwords.originOf(l.url);
            if (!origin || !l.password || store.passwordsFor(origin).includes(l.username)) {
              skipped++;
              continue;
            }
            store.savePassword(origin, l.username, await passwords.seal(l.password));
            imported++;
          }
          return json({ imported, skipped });
        }
        case "GET /api/sessions": // the saved sessions (sessions.js): [{name, file, saved, size}]
          return json({ dir: sessions.sessionsDir(), sessions: await sessions.list() });
        case "POST /api/sessions/save": { // {name, passphrase, data: {tabs, here, cookies, storage, ai}, replace?, file?}: saved, encrypted (file: that one overwritten, if its passphrase is this)
          const b = await body();
          if (b.file !== undefined) {
            if (!sessions.ownFile(b.file)) throw httpError(400, "not a saved session of phil's");
            await sessions.load(b.file, String(b.passphrase ?? "")); // (the wrong passphrase: refused, as it is)
          }
          // (Over that file itself: not one beside it, where its name has what a new one's wouldn't.)
          return json({ file: await sessions.save(String(b.name ?? ""), String(b.passphrase ?? ""), b.data ?? {}, { replace: !!b.replace, file: b.file ?? null }) });
        }
        case "POST /api/sessions/open": { // {file, passphrase}: decrypted, opened in a new private window (its data given it once)
          const b = await body();
          if (!sessions.ownFile(b.file)) throw httpError(400, "not a saved session of phil's");
          const data = await sessions.load(b.file, String(b.passphrase ?? ""));
          const id = crypto.randomUUID();
          restoring.set(id, data);
          setTimeout(() => restoring.delete(id), 120_000); // (not taken in 2 minutes: forgotten)
          if (open) open({ app: "browser", urls: [], private: true, restore: id });
          return json({ ok: true, tabs: (data.tabs ?? []).length });
        }
        case "GET /api/sessions/restore": { // ?id=: the session a window was opened for, once
          const id = url.searchParams.get("id") ?? "", data = restoring.get(id);
          restoring.delete(id);
          return json(data ?? null);
        }
        case "DELETE /api/sessions": {
          const file = url.searchParams.get("file");
          if (!sessions.ownFile(file)) throw httpError(400, "not a saved session of phil's");
          await Deno.remove(file);
          return json({ ok: true });
        }
        // The AI page (ui/app.js aiPage): Ollama's (http://127.0.0.1:11434, or $OLLAMA_HOST) models,
        // and a context continued (its text, raw: the model goes on from it, a stream of its words).
        case "GET /api/fonts": { // the desktop's font families that can write text (fontconfig's: English, not symbols)
          const out = await new Deno.Command("fc-list", { args: [":lang=en", "family"], stdout: "piped", stderr: "null" }).output().catch(() => null);
          const fonts = new Set();
          for (const l of new TextDecoder().decode(out?.stdout ?? new Uint8Array()).split("\n")) if (l.trim() && !/dingbat|d050000l|symbol|emoji|icon|awesome|math|wingding|webding/i.test(l)) fonts.add(l.split(",")[0].trim());
          return json({ fonts: [...fonts].sort((a, b) => a.localeCompare(b)) });
        }
        // (Models Ollama has loaded, their memory (GPU's: size_vram); one unloaded: its memory freed.)
        case "GET /api/ai/loaded": {
          const r = await fetch(`${ollama()}/api/ps`, { signal: AbortSignal.timeout(5000) }).catch(() => null);
          if (!r?.ok) return json({ loaded: [] });
          return json({ loaded: ((await r.json()).models ?? []).map((m) => ({ name: m.name, vram: m.size_vram ?? 0, size: m.size ?? 0 })) });
        }
        case "POST /api/ai/unload": { // {model}
          const { model } = await body();
          const r = await fetch(`${ollama()}/api/generate`, { method: "POST", body: JSON.stringify({ model: String(model ?? ""), keep_alive: 0 }) }).catch((err) => ({ ok: false, statusText: err.message }));
          if (!r.ok) throw httpError(502, `Ollama: ${(await r.text?.().catch(() => "")) || r.statusText}`);
          await r.body?.cancel();
          return json({ ok: true });
        }
        // (A model's own defaults, what's used when it's not told otherwise: its Modelfile's, else
        // Ollama's (temperature 0.8; context $OLLAMA_CONTEXT_LENGTH, else 4096); the most it can read.)
        case "GET /api/ai/defaults": {
          const r = await fetch(`${ollama()}/api/show`, { method: "POST", body: JSON.stringify({ model: url.searchParams.get("model") ?? "" }), signal: AbortSignal.timeout(5000) }).catch(() => null);
          const d = r?.ok ? await r.json() : {};
          const param = (k) => Number(new RegExp(`^${k}\\s+(\\S+)`, "m").exec(d.parameters ?? "")?.[1]) || null;
          const max = Object.entries(d.model_info ?? {}).find(([k]) => k.endsWith(".context_length"))?.[1] ?? null;
          return json({ temperature: param("temperature") ?? 0.8, numCtx: param("num_ctx") ?? (Number(Deno.env.get("OLLAMA_CONTEXT_LENGTH")) || 4096), maxCtx: max });
        }
        case "GET /api/ai/models": {
          const r = await fetch(`${ollama()}/api/tags`, { signal: AbortSignal.timeout(5000) }).catch(() => null);
          if (!r?.ok) return json({ models: [], error: "Ollama isn't running (ollama serve)" });
          return json({ models: ((await r.json()).models ?? []).map((m) => m.name) });
        }
        case "POST /api/ai/generate": {
          // {model, mode: "chat" | "raw", messages | prompt, think, options}: chat, the answer (or the
          // last, the model's, gone on with); raw, the prompt as it is, gone on from. Streamed: a line
          // of JSON each piece, {text} or {thinking}.
          const b = await body();
          const raw = b.mode === "raw";
          const options = Object.fromEntries(Object.entries(b.options ?? {}).filter(([k, v]) => ["temperature", "num_ctx"].includes(k) && typeof v === "number"));
          const messages = (Array.isArray(b.messages) ? b.messages : []).map((m) => ({ role: ["system", "user", "assistant"].includes(m.role) ? m.role : "user", content: String(m.content ?? "") }));
          const r = await fetch(`${ollama()}/api/${raw ? "generate" : "chat"}`, {
            method: "POST", signal: req.signal,
            body: JSON.stringify(raw
              ? { model: String(b.model ?? ""), prompt: String(b.prompt ?? ""), raw: true, stream: true, think: !!b.think, options }
              : { model: String(b.model ?? ""), messages, stream: true, think: !!b.think, options }),
          }).catch((err) => ({ ok: false, statusText: err.message }));
          if (!r.ok) throw httpError(502, `Ollama: ${(await r.text?.().catch(() => "")) || r.statusText}`);
          const lines = r.body.pipeThrough(new TextDecoderStream()).pipeThrough(new TransformStream({
            transform(chunk, c) {
              this.rest = (this.rest ?? "") + chunk;
              const parts = this.rest.split("\n");
              this.rest = parts.pop();
              for (const p of parts) {
                if (!p.trim()) continue;
                const m = JSON.parse(p);
                if (m.error) c.error(new Error(m.error));
                const text = m.message?.content ?? m.response, thinking = m.message?.thinking ?? m.thinking;
                if (thinking) c.enqueue(JSON.stringify({ thinking }) + "\n");
                if (text) c.enqueue(JSON.stringify({ text }) + "\n");
              }
            },
          })).pipeThrough(new TextEncoderStream());
          return new Response(lines, { headers: { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store" } });
        }
        case "GET /api/version": { // what's running and what's installed: phil's (its commit) and salir's (its build's folder)
          const phil = await buildInfo();
          // (The file it's run from, as installed now: replaced by an install, its own path says
          // "… (deleted)", the new one's at the path without it.)
          const installed = await Deno.stat(Deno.execPath().replace(/ \(deleted\)$/, "")).then((s) => s.mtime?.getTime() ?? 0, () => 0);
          const compiled = !/\/deno$/.test(Deno.execPath());
          // (This engine's salir: its child running --control; its build: its program's folder.)
          // (Through ps and readlink: Deno reads /proc only with every permission, which phil's
          // compiled engine hasn't.)
          const run = async (cmd, ...args) => {
            const out = await new Deno.Command(cmd, { args, stdin: "null", stdout: "piped", stderr: "null" }).output().catch(() => null);
            return out?.success ? new TextDecoder().decode(out.stdout) : "";
          };
          let running = null;
          const child = (await run("ps", "--ppid", String(Deno.pid), "-o", "pid=,args=")).split("\n").find((l) => / --control( |$)/.test(l));
          const pid = child?.trim().split(/\s+/)[0];
          if (pid) running = (await run("readlink", `/proc/${pid}/exe`)).trim().replace(/\/salir$/, "") || null;
          const lib = join(Deno.env.get("HOME") ?? "/", ".local", "lib", "salir");
          const current = await Deno.realPath(lib).catch(() => null);
          const name = (p) => p?.split("/").pop() ?? null;
          return json({
            phil: { ...phil, newer: compiled && !!phil.built && installed > Date.parse(phil.built) + 60_000 },
            salir: { running: name(running), installed: name(current), newer: !!running && !!current && running !== current },
            canRestart: !!restart,
          });
        }
        case "POST /api/app-window": { // {url, profile}: the page in a window of its own, Chromium's (the engine's)
          const { url: page, profile: web } = await body();
          if (!appWindow) throw httpError(400, "this engine can't open windows of its own (it's a standalone one)");
          if (!/^(https?|file):/i.test(String(page ?? ""))) throw httpError(400, "Only a web page or a file opens in a window of its own");
          if (!/^(default|private-[\w-]+)$/.test(String(web ?? "default"))) throw httpError(400, "Unknown profile");
          appWindow({ url: String(page), profile: String(web ?? "default") });
          return json({ ok: true });
        }
        case "POST /api/restart": { // the engine started again (an update installed): every window's tabs kept, opened again
          if (!restart) throw httpError(400, "this engine can't restart itself (it's a standalone one)");
          await release(req);
          restart({ open: { app: "browser", urls: [] } }); // (this engine's windows closed by it)
          return json({ ok: true });
        }
        case "POST /api/exit": {
          // The browser exited (its menu's Exit): every window's tabs kept (each window saves its own
          // as it's told, then closes), to open again, a window each, as it starts; those of before
          // that aren't open forgotten.
          await release(req);
          for (const w of windows.values()) w.send({ exit: true });
          return json({ ok: true });
        }
        case "POST /api/session": {
          // {window, tabs: [{url, title}], here, ai?}: a window's tabs, to be opened again (its AI
          // page's with them when it's changed: not sent, as it was kept).
          const b = await body();
          const { window: w, tabs, here, ai } = b;
          const aiKept = ai && typeof ai === "object" ? { model: String(ai.model ?? ""), context: String(ai.context ?? "").slice(0, 4_000_000), open: !!ai.open, options: ai.options && typeof ai.options === "object" && JSON.stringify(ai.options).length < 10_000 ? ai.options : {} } : null;
          if (!priv && Array.isArray(tabs)) store.saveSession(String(w), tabs.slice(0, MAX_TABS).map((t) => ({ url: String(t.url ?? ""), title: String(t.title ?? "") })), Number(here) || 0, "ai" in b ? aiKept : undefined);
          return json({ ok: true });
        }
        case "POST /api/restore": { // (not a GET: it forgets the session it gives)
          // What a window starting opens again: the session it's given (?session=: another window
          // opened for it), else, no other window open, the last one kept; the rest kept, each in
          // a window of its own.
          if (priv) return json({ tabs: null });
          const me = url.searchParams.get("window") ?? "", asked = url.searchParams.get("session");
          const kept = store.sessions();
          if (asked) {
            const s = kept.find((k) => k.window === asked);
            if (s) store.forgetSession(s.window);
            return json(s ? { tabs: s.tabs, here: s.here, ai: s.ai } : { tabs: null });
          }
          if ([...windows].some(([id, w]) => id !== me && !w.private) || !kept.length) return json({ tabs: null });
          const [first, ...rest] = kept;
          store.forgetSession(first.window);
          for (const s of rest) spawn(engineCommand()[0], [...engineCommand().slice(1), "browser", ...(incognito ? ["--incognito"] : []), `--session=${s.window}`]);
          return json({ tabs: first.tabs, here: first.here, ai: first.ai });
        }
        case "GET /api/playlist/youtube": {
          // The playlist on YouTube ("Watch", private, yours: ui/youtube.js does it, in a YouTube
          // page of a window's): its id, what's to add and take away there; ?claim=<window>: that
          // window's to do it (one at a time: {busy} for another's, a minute at most).
          const claim = url.searchParams.get("claim");
          const st = store.settings();
          const p = { list: st.youtubeList ?? null, ...store.youtubePending(), ordered: !!st.youtubeOrdered, order: st.youtubeOrdered ? [] : store.youtubeOrder(), error: youtubeError };
          if (claim) {
            if (youtubeClaim && youtubeClaim.window !== claim && Date.now() - youtubeClaim.at < 60_000) return json({ ...p, busy: true });
            youtubeClaim = { window: claim, at: Date.now() };
          }
          return json(p);
        }
        case "POST /api/playlist/youtube": {
          // What was done there: {list} (found or made), {added: [video]}, {removed: [video]},
          // {missing: true} (the list gone: a new one, all again), {error}.
          const b = await body();
          if (b.release) return (youtubeClaim = null), json({ ok: true }); // (nothing to do: the claim given back, unsaid)
          if (b.missing) (store.forgetYouTube(), store.setSettings({ youtubeList: null, youtubeOrdered: false }));
          if (typeof b.ordered === "boolean") store.setSettings({ youtubeOrdered: b.ordered }); // (false: a video not moved, all put in order next time)
          if (typeof b.list === "string" && b.list) store.setSettings({ youtubeList: b.list });
          for (const v of Array.isArray(b.added) ? b.added : []) store.setOnYouTube(String(v), true);
          for (const v of Array.isArray(b.removed) ? b.removed : []) store.removedFromYouTube(String(v));
          youtubeError = typeof b.error === "string" ? b.error : null;
          youtubeClaim = null;
          toldPlaylist({ youtube: true });
          return json({ ok: true });
        }
        case "GET /api/playlist": {
          const q = url.searchParams.get("q");
          if (q) return json({ days: store.playlistDays(), day: null, query: q, videos: store.searchPlaylist(q) });
          const days = store.playlistDays();
          const day = url.searchParams.get("day") || days[0]?.day || today();
          return json({ days, day, videos: store.playlist(day) });
        }
        case "DELETE /api/playlist":
          store.removeFromPlaylist(url.searchParams.get("day") ?? "", url.searchParams.get("video") ?? "");
          toldPlaylist({ day: url.searchParams.get("day") });
          return json({ ok: true });
        case "GET /api/load": // the system's load now (load.js): the GPU's, the CPU's, memory, each process's
          return json(await load.sample());
        case "GET /api/load/service": // a systemd service: what it is, its package (services.js)
          return json(await serviceInfo(url.searchParams.get("unit"), url.searchParams.get("user") === "1"));
        case "POST /api/load/service": { // {unit, user, action: stop|start|restart|enable|disable}: 401: sudo's password wanted
          const { unit, user, action } = await body();
          return json(await serviceAction(unit, !!user, action));
        }
        case "GET /api/load/service-log":
          return json(await serviceLog(url.searchParams.get("unit"), url.searchParams.get("user") === "1", url.searchParams.get("lines")));
        case "POST /api/load/uninstall": { // {package, go}: without go, what would go; with it, gone (401: sudo's password wanted)
          const { package: pkg, go } = await body();
          return json(await uninstallPackage(pkg, !!go));
        }
        case "POST /api/sudo": { // {password, why}: for sudo (apps/phil/sudo.js), after a 401; 401 again when it's wrong
          const { password, why } = await body();
          if (!(await sudoPassword(password ?? ""))) throw httpError(401, `That password didn't work.${why ? ` ${why}` : ""}\nPassword for sudo:`);
          return json({ ok: true });
        }
        case "GET /api/load/process": // one process in full (its arguments as given, program, folder...)
          return json(await processDetails(Number(url.searchParams.get("pid"))));
        case "POST /api/load/note": {
          // {match: {exe, name, args}, title, text, index?}: your note on what a process is (a new
          // one, or `index`'s changed; no title nor text: it gone): processes.js.
          const { match, title = "", text = "", index } = await body();
          const list = await yourNotes();
          const note = { match: { ...(match?.exe ? { exe: String(match.exe) } : {}), ...(match?.name ? { name: String(match.name) } : {}), ...(match?.args ? { args: String(match.args) } : {}) }, title: String(title), text: String(text) };
          if (Number.isInteger(index) && list[index]) {
            if (!note.title && !note.text) list.splice(index, 1);
            else list[index] = note;
          } else if (note.title || note.text) list.push(note);
          await saveYourNotes(list);
          return json({ ok: true });
        }
        case "GET /api/downloads":
          return json({ downloads: store.downloads() });
        case "DELETE /api/downloads":
          store.clearDownloads();
          return json({ ok: true });
        case "POST /api/open": {
          const { path, folder } = await body();
          if (typeof path !== "string" || !path.startsWith("/")) throw httpError(400, "a file's path, please");
          if (folder) spawn(engineCommand()[0], [...engineCommand().slice(1), "phil", ...(incognito ? ["--incognito"] : []), dirname(path)]);
          else spawn("xdg-open", [path]);
          return json({ ok: true });
        }
        case "POST /api/choose": {
          const { mode, name } = await body();
          return json({ paths: await choose(mode, name, incognito) });
        }
        case "POST /api/window": {
          // (By this engine: this window's, its profile with it. Not the command, which goes to the
          // newest engine, another after an install, its browser kept from this one's profile.)
          // (adopt: a tab dragged out of a window, its page live (ui/app.js releaseTab): this engine's
          // salir's, so not by another's.)
          const { private: p, url: page, adopt } = await body();
          if (open) open({ app: "browser", urls: page ? [String(page)] : [], private: !!p, ...(adopt && typeof adopt === "object" ? { adopt } : {}) });
          else spawn(engineCommand()[0], [...engineCommand().slice(1), "browser", ...(incognito ? ["--incognito"] : []), ...(p ? ["--private"] : []), ...(page ? [String(page)] : [])]);
          return json({ ok: true });
        }
        case "GET /api/print-path": {
          const dir = join(runtimeDir(), "browser-print");
          await Deno.mkdir(dir, { recursive: true });
          const title = (url.searchParams.get("title") || "page").replace(/[/\0]/g, "_").slice(0, 80).trim() || "page";
          return json({ path: join(dir, `${title} ${Date.now()}.pdf`) });
        }
        case "POST /api/import-brave": {
          const found = await readBrave();
          if (!found) throw httpError(404, "Brave's profile isn't here (~/.config/BraveSoftware/Brave-Browser/Default)");
          const counts = store.import(found, "Brave");
          store.setSettings({ imported: true });
          return json({ ...counts, bookmarksAll: store.bookmarks() });
        }
        case "GET /api/events": {
          const id = url.searchParams.get("id") ?? crypto.randomUUID();
          const priv = url.searchParams.get("private") === "1";
          let controller;
          const bytes = new TextEncoder();
          const stream = new ReadableStream({
            start(c) {
              controller = c;
              windows.set(id, { send: (m) => c.enqueue(bytes.encode(`data: ${JSON.stringify(m)}\n\n`)), focused: Date.now(), private: priv });
              c.enqueue(bytes.encode(": hello\n\n"));
            },
            cancel() {
              windowGone(id);
            },
          });
          req.signal?.addEventListener("abort", () => {
            windowGone(id);
            try {
              controller?.close();
            } catch { /* closed */ }
          });
          return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-store" } });
        }
        case "POST /api/notifications": {
          // {origin, allowed: true | false | null}: a site's notifications allowed, blocked, or asked
          // about again; every window told (not a private one's: those ask each time).
          const { origin, allowed } = await body();
          if (priv || !/^https?:\/\//.test(origin ?? "")) return json({ ok: false });
          store.setNotifications(String(origin), typeof allowed === "boolean" ? allowed : null);
          for (const w of windows.values()) if (!w.private) w.send({ notifications: { [origin]: typeof allowed === "boolean" ? allowed : null } });
          return json({ ok: true });
        }
        case "GET /api/userscripts": // {dir, scripts}: the userscripts (userscripts.js)
          await userscripts.ready;
          return json({ dir: userscripts.dir, scripts: await userscripts.list() });
        case "POST /api/userscripts": { // {file, enabled}: one switched on or off; {create: name}: a new one, opened in textedit; {edit: file}: opened in it
          const b = await body();
          if (b.create !== undefined) {
            const path = await userscripts.create(String(b.create));
            spawn(engineCommand()[0], [...engineCommand().slice(1), "textedit", path]);
            return json({ ok: true, file: path });
          }
          const own = (f) => typeof f === "string" && dirname(f) === userscripts.dir && f.endsWith(".user.js");
          if (b.edit !== undefined) {
            if (!own(b.edit)) return json({ ok: false });
            spawn(engineCommand()[0], [...engineCommand().slice(1), "textedit", b.edit]);
            return json({ ok: true });
          }
          if (b.folder) {
            spawn(engineCommand()[0], [...engineCommand().slice(1), "phil", userscripts.dir]);
            return json({ ok: true });
          }
          if (!own(b.file)) return json({ ok: false });
          await userscripts.enable(b.file.split("/").pop(), !!b.enabled);
          return json({ ok: true });
        }
        case "POST /api/unblocked": {
          // {host, on}: the site left as it is (nothing blocked, nothing put in its pages), or not;
          // every window told (its views: salir reads the file again).
          const { host, on } = await body();
          if (!/^[\w.-]+$/.test(host ?? "")) return json({ ok: false });
          if (priv && on) privateUnblocked.add(String(host).toLowerCase());
          else (privateUnblocked.delete(String(host).toLowerCase()), store.setUnblocked(String(host).toLowerCase(), !!on));
          await writeUnblocked();
          for (const w of windows.values()) w.send({ unblocked: unblockedNow() });
          if (!priv) tellEngines({ unblocked: true });
          return json({ ok: true });
        }
        case "POST /api/notify": {
          // {window, tab, notification}: on the desktop; clicked, its window told ({notificationClick}),
          // and gone ({notificationClosed}).
          const { window, tab, notification: n } = await body();
          const tell = (m) => windows.get(window)?.send(m);
          notifier.show(n, {
            onClick: () => tell({ notificationClick: { id: n.id, tab } }),
            onClose: () => tell({ notificationClosed: { id: n.id, tab } }),
          }).catch((err) => console.error(`browser: a notification: ${err.message}`));
          return json({ ok: true });
        }
        case "POST /api/notify-close":
          notifier.close(String((await body()).id));
          return json({ ok: true });
        case "POST /api/raise": // {title}: its window brought forward (Hyprland's)
          await raiseWindow(String((await body()).title ?? ""));
          return json({ ok: true });
        case "POST /api/focused": { // {id, title?}: the window used (its title: Hyprland's for it, tab-over)
          const b = await body();
          const w = windows.get(b.id);
          if (w) w.focused = Date.now();
          if (w && typeof b.title === "string") w.title = b.title;
          // (Which of Hyprland's windows it is: the one used now, if it's titled so. A tab dragged to
          // it finds it by that: by its title, two windows titled the same took each other's.)
          if (w && typeof b.title === "string") {
            const active = await hyprJson("activewindow");
            if (active?.address && active.title === b.title) {
              for (const o of windows.values()) if (o !== w && o.address === active.address) o.address = null;
              w.address = active.address;
            }
          }
          return json({ ok: true });
        }
        case "POST /api/tab-float": { // {title, icon, grab}: a tab dragged out: floating; {label}: what it says; {end: true}: let go
          const b = await body();
          if (b.end) endFloat();
          else if (b.title === undefined && b.label !== undefined) floating?.send?.({ label: String(b.label) }); // (what it says, only)
          else startFloat(b).catch((err) => (endFloat(), console.error(`browser: a tab dragged out: ${err.message}`)));
          return json({ ok: true });
        }
        case "GET /api/float-events": { // the floating tab's page: told what to say, and to close
          const f = url.searchParams.get("f");
          const me = floating?.f === f ? floating : null;
          const bytes = new TextEncoder();
          return new Response(new ReadableStream({
            start(c) {
              const send = (m) => {
                try {
                  c.enqueue(bytes.encode(`data: ${JSON.stringify(m)}\n\n`));
                } catch { /* closed */ }
              };
              if (me) me.send = send;
              c.enqueue(bytes.encode(": hello\n\n"));
              if (!me || floating !== me) send({ close: true }); // (let go before it came)
            },
          }), { headers: { "content-type": "text/event-stream", "cache-control": "no-store" } });
        }
        case "POST /api/window-title": { // {id, title}: its window's title now
          const b = await body();
          const w = windows.get(b.id);
          if (w) w.title = String(b.title ?? "");
          return json({ ok: true });
        }
        case "POST /api/tab-over": {
          // {id}: a tab dragged out of window id: another browser window of this engine's under the
          // pointer (Hyprland's: its title), told where (it marks the place in its strip): {target};
          // {id, drop: {url, adopt?...}}: let go there: the tab opened in it, the window brought forward:
          // {moved}; {id, end: true}: let go elsewhere (the mark taken away).
          const b = await body();
          const from = windows.get(b.id);
          const at = b.end ? null : await windowAtPointer();
          // (The window there: the one known by Hyprland's address; by its title if none's known yet.)
          const others = [...windows].filter(([id, w]) => id !== b.id && !!w.private === !!from?.private);
          const known = at && [...windows.values()].some((w) => w.address === at.address);
          const hit = at && (known ? others.find(([, w]) => w.address === at.address) : others.find(([, w]) => !w.address && w.title === at.title));
          if (dragTarget && dragTarget !== hit?.[0]) windows.get(dragTarget)?.send({ dragOver: null });
          dragTarget = hit?.[0] ?? null;
          if (!hit) return json({ target: false, moved: false });
          if (b.drop) {
            dragTarget = null;
            // (Its page live, let go of by its view (ui/app.js releaseTab): the other window's view adopts it.)
            hit[1].send({ dragOver: null, dropTab: { ...(b.drop.adopt != null ? b.drop : {}), url: String(b.drop.url ?? ""), x: at.x } });
            await focusWindow(at.address);
            return json({ target: true, moved: true });
          }
          hit[1].send({ dragOver: { x: at.x } });
          return json({ target: true, moved: false });
        }
      }
      return null;
    },
    // `browser URL` with a window open: the addresses in new tabs of the one last used (not a private one).
        control(message) {
      // (Cookies to keep, `browser --brave-cookies SITE`'s: a window's page gives them to the browser.)
      if (Array.isArray(message.setCookies)) {
        const w = [...windows.values()].filter((w) => !w.private).sort((a, b) => b.focused - a.focused)[0];
        if (!w) return { ok: false, say: "No browser window open (not a private one): open one, and again." };
        w.send({ setCookies: message.setCookies });
        return { ok: true };
      }
      if (!Array.isArray(message.open)) return { ok: false };
      const last = [...windows.values()].filter((w) => !w.private).sort((a, b) => b.focused - a.focused)[0];
      if (!last) return { ok: false };
      last.send({ open: message.open });
      return { ok: true };
    },
  };
}

// DuckDuckGo's suggestions for what's typed (["q", [...]]); none if it doesn't answer soon.
async function searchSuggestions(q) {
  try {
    const res = await fetch(`https://duckduckgo.com/ac/?q=${encodeURIComponent(q)}&type=list`, { signal: AbortSignal.timeout(1500), headers: { "user-agent": AGENT } });
    const data = await res.json();
    return (Array.isArray(data?.[1]) ? data[1] : []).filter((s) => typeof s === "string").slice(0, 5);
  } catch {
    return [];
  }
}

// A download, in phil's Transfers (browserdownloads.js: a report file each, while it's under way):
// one at a time for each (a "progress" written after its "complete" would leave it there).
const reporting = new Map();
function report(d, priv) {
  const next = (reporting.get(d.id) ?? Promise.resolve()).then(() => writeReport(d, priv)).catch(() => {});
  reporting.set(d.id, next);
  next.then(() => reporting.get(d.id) === next && reporting.delete(d.id));
  return next;
}

async function writeReport(d, priv) {
  const dir = join(runtimeDir(), "transfers");
  const file = join(dir, `browser-${d.id.replace(/[^\w.-]/g, "_")}.json`);
  if (!["started", "progress", "paused"].includes(d.state)) return void await Deno.remove(file).catch(() => {});
  const total = Number(d.total) > 0 ? Number(d.total) : null;
  const r = {
    id: `browser-${d.id}`, app: "Browser", name: d.name, target: d.path, path: d.path, bytes: Number(d.received) || 0, total,
    percent: total ? Math.round((Number(d.received) || 0) / total * 100) : null, speed: Number(d.speed) || 0,
    eta: total && d.speed > 0 ? Math.round((total - d.received) / d.speed) : null,
    state: d.state === "paused" ? "paused" : "downloading", started: d.started, pid: d.pid ?? Deno.pid, incognito: priv, stoppable: !!d.stoppable,
  };
  await Deno.mkdir(dir, { recursive: true });
  await Deno.writeTextFile(`${file}.tmp`, JSON.stringify(r));
  await Deno.rename(`${file}.tmp`, file);
}

// Paths chosen in phil's file chooser (phil --choose): a web page's file dialog.
async function choose(mode, name, incognito) {
  const what = mode === "folder" ? "dir" : mode === "save" ? "save" : "open";
  const dir = await Deno.makeTempDir({ prefix: "phil-choose-" });
  try {
    const out = join(dir, "chosen");
    const args = [...engineCommand().slice(1), "phil", ...(incognito ? ["--incognito"] : []), "--choose", what, "--out", out, ...(mode === "multiple" ? ["--multiple"] : [])];
    if (mode === "save" && name) args.push(join(home(), "Downloads", String(name).replace(/[/\0]/g, "_")));
    const { success } = await new Deno.Command(engineCommand()[0], { args, stdin: "null", stdout: "null", stderr: "null" }).output();
    if (!success) return [];
    return (await Deno.readTextFile(out).catch(() => "")).split("\n").filter(Boolean);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
}

function spawn(cmd, args) {
  const child = new Deno.Command(cmd, { args, stdin: "null", stdout: "null", stderr: "null" }).spawn();
  child.unref();
  child.status.catch(() => {});
}

const exists = (path) => Deno.stat(path).then(() => true, () => false);
