// browser's server: its history, bookmarks, settings (store.js: DuckDB), the hosts it
// blocks, and what the page can't do itself (a file opened, a window, a file chosen).
// Runs in the engine's server worker (engine/server.js). A private window's page says
// so (?private=1 on what it asks): nothing it does is kept.
//
//   GET    /api/state               {settings, engines, bookmarks, zoom, blocklist, incognito}
//   PUT    /api/settings            {key: value}: changed; the settings
//   POST   /api/visit               {url, title, typed}: a page visited
//   POST   /api/title               {url, title}: its title, as it came
//   GET    /api/history?q=&before=  {visits}: the newest first
//   DELETE /api/history?url= | ?since=   a page forgotten, or the visits since then (ms; 0: all)
//   GET    /api/suggest?q=          {pages, bookmarks, searches}: for the address bar
//   GET    /api/top                 {sites}: the most visited (a new tab's)
//   POST   /api/bookmarks           {parent, title, url, folder}: {id}; PUT ?id= changed; DELETE ?id=
//   PUT    /api/zoom                {host, level}: a site's zoom
//   POST   /api/download            a web view's download message: kept, and shown in phil's Transfers
//   GET    /api/downloads           {downloads}; DELETE: the finished ones forgotten
//   POST   /api/open                {path}: a file, in its program; {path, folder: true}: its folder, in phil
//   POST   /api/choose              {mode: open | multiple | folder | save, name}: {paths} (phil's chooser)
//   POST   /api/window              {private, url}: a new window
//   GET    /api/print-path?title=   where a page printed (to a PDF) goes
//   POST   /api/import-brave        Brave's bookmarks and history taken in: {bookmarks, pages}
//   GET    /api/events              (server-sent) addresses to open in a new tab (`browser URL` with a window open)
//   POST   /api/focused             {id}: this window was the one last used
import { dirname, join } from "@std/path";
import { httpError, json } from "../../engine/http.js";
import { engineCommand } from "../../engine/instance.js";
import { readBrave } from "./brave.js";
import { BrowserStore, SEARCH_ENGINES } from "./store.js";

export const UI_DIR = new URL("./ui/", import.meta.url);

const BLOCKLIST_URL = "https://raw.githubusercontent.com/StevenBlack/hosts/master/hosts";
const BLOCKLIST_DAYS = 7;
const AGENT = "phil-browser";

const home = () => Deno.env.get("HOME") ?? "/";
const cacheDir = () => join(Deno.env.get("XDG_CACHE_HOME") || join(home(), ".cache"), "phil", "browser");
const runtimeDir = () => join(Deno.env.get("XDG_RUNTIME_DIR") || "/tmp", "phil");

export function createServer({ profile = {} }) {
  const incognito = !!profile.incognito;
  // (Another engine with it open already: one in memory, for this engine's windows.)
  let store, kept = !incognito;
  try {
    store = new BrowserStore(undefined, { memory: incognito });
  } catch (err) {
    console.error(`browser: ${err.message}; history and bookmarks aren't kept in this engine`);
    store = new BrowserStore(undefined, { memory: true });
    kept = false;
  }
  const blocklist = join(cacheDir(), "hosts.txt");
  refreshBlocklist(blocklist);

  // Windows listening for addresses to open (server-sent events), and the one last used.
  const windows = new Map(); // id -> {send, focused}
  const started = new Map(); // a download's id -> when it began

  return {
    async handle(req, url) {
      const route = `${req.method} ${url.pathname}`;
      const priv = incognito || url.searchParams.get("private") === "1";
      const body = () => req.json();
      switch (route) {
        case "GET /api/state":
          return json({
            settings: store.settings(), engines: SEARCH_ENGINES, bookmarks: store.bookmarks(), zoom: store.zoomLevels(),
            blocklist: await exists(blocklist) ? blocklist : null, incognito, kept,
          });
        case "PUT /api/settings":
          return json(store.setSettings(await body()));
        case "POST /api/visit": {
          const { url: page, title, typed } = await body();
          if (!priv) store.visit(String(page), title ? String(title) : null, { typed: !!typed });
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
          const bookmarks = q ? store.bookmarks().filter((b) => !b.folder && `${b.title} ${b.url}`.toLowerCase().includes(q.toLowerCase())).slice(0, 4) : [];
          const searches = q && store.settings().suggest && !priv ? await searchSuggestions(q) : [];
          return json({ pages: store.matches(q), bookmarks, searches });
        }
        case "GET /api/top":
          return json({ sites: store.topSites() });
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
          if (!priv) store.download({ ...d, id: key, started: started.get(key) });
          await report({ ...d, id: key, started: started.get(key) }, priv);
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
          const { private: p, url: page } = await body();
          spawn(engineCommand()[0], [...engineCommand().slice(1), "browser", ...(incognito ? ["--incognito"] : []), ...(p ? ["--private"] : []), ...(page ? [String(page)] : [])]);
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
              windows.delete(id);
            },
          });
          req.signal?.addEventListener("abort", () => {
            windows.delete(id);
            try {
              controller?.close();
            } catch { /* closed */ }
          });
          return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-store" } });
        }
        case "POST /api/focused": {
          const w = windows.get((await body()).id);
          if (w) w.focused = Date.now();
          return json({ ok: true });
        }
      }
      return null;
    },
    // `browser URL` with a window open: the addresses in new tabs of the one last used (not a private one).
    control(message) {
      if (!Array.isArray(message.open)) return { ok: false };
      const last = [...windows.values()].filter((w) => !w.private).sort((a, b) => b.focused - a.focused)[0];
      if (!last) return { ok: false };
      last.send({ open: message.open });
      return { ok: true };
    },
  };
}

// The hosts list ads and trackers are refused from (salir's web views: blocklist): fetched
// when it's older than BLOCKLIST_DAYS (in the background; the old one's used till then).
async function refreshBlocklist(path) {
  try {
    const st = await Deno.stat(path).catch(() => null);
    if (st?.mtime && Date.now() - st.mtime.getTime() < BLOCKLIST_DAYS * 86_400_000) return;
    const res = await fetch(BLOCKLIST_URL, { signal: AbortSignal.timeout(60_000), headers: { "user-agent": AGENT } });
    if (!res.ok) throw new Error(`${res.status}`);
    const text = await res.text();
    if (!/^0\.0\.0\.0 /m.test(text)) throw new Error("not a hosts list");
    await Deno.mkdir(dirname(path), { recursive: true });
    await Deno.writeTextFile(`${path}.part`, text);
    await Deno.rename(`${path}.part`, path);
  } catch (err) {
    console.error(`browser: the blocklist wasn't fetched (${err.message})`);
  }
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
    state: d.state === "paused" ? "paused" : "downloading", started: d.started, pid: Deno.pid, incognito: priv, stoppable: false,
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
