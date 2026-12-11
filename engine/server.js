// The engine's servers, in a worker of the engine process. Every app gets its
// own HTTP server on 127.0.0.1, so its pages have an origin of their own and
// keep their absolute URLs. Posts { urls: {app: url}, control } once all are
// listening; then { control: message } for each request to the engine's
// control socket (a window to open, retire, quit), and { control: { restart } }
// from an app.
import { APPS } from "./apps.js";
import { readClipboard, writeClipboard } from "./clipboard.js";
import { errorResponse, json, staticFile, text } from "./http.js";
import { listen } from "./instance.js";
import { themeEvents, themeFile, watchThemes } from "./themes.js";

const KIT_DIR = new URL("./ui/", import.meta.url); // scripts shared by every app's pages
const TRACE = !!Deno.env.get("PHIL_TRACE"); // also logs every request

let running = {}; // the apps' servers, once made

// The main thread's: the first message, the engine's start; then {handOver}: what each app hands on
// to the next engine (a restart's, or this one retired: musicview's music), {handedOver: {app: …}}.
self.onmessage = async (e) => {
  if (!e.data?.handOver) return start(e.data);
  const out = {};
  for (const [name, app] of Object.entries(running)) {
    try {
      const v = await app.server.handOver?.();
      if (v) out[name] = v;
    } catch (err) {
      console.error(`phil-engine: ${name} couldn't hand over: ${err.message}`);
    }
  }
  self.postMessage({ handedOver: out });
};

async function start({ profile, controlSocket, tls }) {
  const token = crypto.randomUUID();
  const quit = () => self.postMessage({ quit: true });
  // A new engine in this one's place, opening `request`'s window (phil's Preferences: Restart engine).
  const restart = controlSocket ? (request) => self.postMessage({ control: { restart: request } }) : null;
  // A window opened by this engine, its own (not by the command: that's the newest engine's, which
  // may be another, after an install: its own salir, a profile of its own).
  const open = (request) => self.postMessage({ control: { open: request } });
  // (A small window of its own on an app's page, floating where the app moves it: a tab dragged out.)
  const float = (request) => self.postMessage({ control: { float: request } });
  // (A web page in a window of its own, Chromium's: the browser's "Open as app window".)
  const appWindow = (request) => self.postMessage({ control: { appWindow: request } });
  watchThemes();
  // (This thread blocked (every app's server is on it): how long, said, as it happens: a page's
  // requests waited that long, unanswered.)
  let tick = performance.now();
  setInterval(() => {
    const now = performance.now(), late = now - tick - 250;
    if (late > 500) console.error(`phil-engine: its servers' thread was blocked ${Math.round(late)} ms (to ${new Date().toTimeString().slice(0, 8)})`);
    tick = now;
  }, 250);
  // Every app's server, then a listening port for each.
  // (One that can't be made (its data's server not starting, say) is told in its window; the others
  // run: it took the worker down, and every app with it.)
  const apps = Object.create(null); // (no "constructor" among them: an app's name comes from a request)
  await Promise.all(Object.entries(APPS).filter(([, app]) => app.server).map(async ([name, app]) => {
    try {
      const mod = await app.server();
      apps[name] = { uiDir: mod.UI_DIR, server: await mod.createServer({ profile, quit, restart, open, float, appWindow, controlSocket }) };
    } catch (err) {
      console.error(`phil-engine: ${name} couldn't start:`, err);
      apps[name] = { uiDir: null, server: { handle: () => text(503, `${name} couldn't start: ${err?.message ?? err}`) } };
    }
  }));
  running = apps;
  const urls = {};
  await Promise.all(Object.keys(apps).map(async (name) => (urls[name] = await serve(name, apps, { token, quit, tls }))));

  // Take over the instance's control socket (if any): its requests go to the main thread.
  let control = "none";
  if (controlSocket) {
    const forward = (message) => self.postMessage({ control: message });
    const listening = await listen(controlSocket, async (message, { stopListening }) => {
      if (message.to) return (await apps[message.to]?.server.control?.(message)) ?? { ok: false }; // for an app
      if (message.retire) {
        await stopListening();
        // (ports of their own given up: phil's phone link; one failing: the engine's retired all the same,
        // not left off the socket and never told)
        await Promise.all(Object.values(apps).map(async (a) => await a.server.retire?.())).catch((err) => console.error(`phil-engine: retiring: ${err.message}`));
      }
      if (!message.ping) forward(message);
      return { ok: true };
    });
    control = listening ? "listening" : "in-use";
  }
  self.postMessage({ urls, control });
}

// Serves app `name`; resolves to its URL with the token (opening it sets the
// session cookie). Besides the app's own files and routes, its pages get
// /engine/ui/ (shared scripts), /themes/ (shared styles and phil's themes,
// from ~/.config/phil/themes; themes.js), /engine/styles (when they change),
// /engine/clipboard (the desktop's
// clipboard) and /engine/embed/<app>/: any other app, to show inside this
// one's window, on this origin (a frame of another origin can't be given the
// keyboard; apps that can be shown so use relative URLs).
function serve(name, apps, { token, quit, tls }) {
  let host, cookie;
  const scheme = tls ? "https" : "http"; // HTTPS for HTTP/2 (tls.js)
  const { promise, resolve } = Promise.withResolvers();
  Deno.serve({
    hostname: "127.0.0.1",
    port: apps[name].server.port ?? 0,
    ...(tls ? { cert: tls.cert, key: tls.key } : {}),
    onListen({ port }) {
      host = `127.0.0.1:${port}`;
      cookie = `${name}-${port}`; // per port, so two engines never overwrite each other's session
      resolve(`${scheme}://${host}/?token=${token}`);
    },
  }, async (req) => {
    let res;
    try {
      res = await handle(req);
    } catch (err) {
      res = errorResponse(err);
    }
    if (TRACE) console.error(`${name}: ${req.method} ${new URL(req.url).pathname} ${res.status}`);
    return res;
  });

  // A request refused: logged (why, and when), as it's told so.
  // (`session`: its cookie's what's missing: the page gets it again and asks once more, kit.js; told apart from an app's own 403.)
  function refused(req, url, why, say, session = false) {
    console.error(`${name}: refused ${req.method} ${url.pathname} at ${new Date().toTimeString().slice(0, 8)}: ${why}`);
    return session ? new Response(say, { status: 403, headers: { "content-type": "text/plain; charset=utf-8", "x-phil-session": "none" } }) : text(403, say);
  }

  function handle(req) {
    const url = new URL(req.url);
    // Only answer requests addressed to us (blocks DNS rebinding) that carry the session cookie.
    // (HTTP/2 has no Host header: its address, :authority, is the URL's.)
    if ((req.headers.get("host") ?? url.host) !== host) return refused(req, url, `addressed to ${req.headers.get("host") ?? url.host}`, "Forbidden");
    if (url.searchParams.get("token") === token) {
      url.searchParams.delete("token"); // keep the rest of the query; the #fragment carries over by itself
      return new Response(null, {
        status: 303,
        // (Its page kept: a window opened on one, a floating tab's.)
        headers: { location: url.pathname + url.search, "set-cookie": `${cookie}=${token}; HttpOnly; SameSite=Strict; Path=/` },
      });
    }
    const cookies = (req.headers.get("cookie") ?? "").split(/;\s*/);
    if (!cookies.includes(`${cookie}=${token}`)) {
      // (What it had: phil's cookies' names, not their values; whether its own was there with another value.)
      const names = cookies.map((c) => c.split("=")[0]).filter(Boolean);
      const own = cookies.some((c) => c.startsWith(`${cookie}=`)) ? `${cookie} there, another value` : `no ${cookie}`;
      return refused(req, url, `${own}; ${names.length} cookies: ${names.slice(0, 12).join(" ")}${names.length > 12 ? " …" : ""}`, "Forbidden: open the URL printed by the app", true);
    }
    if (req.headers.get("upgrade") === "websocket" && req.headers.get("origin") !== `${scheme}://${host}`) {
      return text(400, "Bad request");
    }

    const embed = /^\/engine\/embed\/([\w-]+)(\/.*)$/.exec(url.pathname);
    if (embed && apps[embed[1]]) {
      url.pathname = embed[2];
      return route(req, url, apps[embed[1]]);
    }
    if (req.method === "POST" && url.pathname === "/api/quit") { // the close button in --browser mode (windows close natively)
      quit();
      return json({ ok: true });
    }
    // (An app's page, its session in it (kit.js): its cookie lost (it was: all of a window's, once),
    // its page has it set again, not every request of its refused till it's restarted.)
    if (req.method === "GET" && url.pathname === "/") {
      return route(req, url, apps[name]).then(async (res) => {
        if (!res.ok || !(res.headers.get("content-type") ?? "").includes("html")) return res;
        const html = (await res.text()).replace(/<head>/i, `<head>\n  <meta name="phil-session" content="${token}">`);
        const headers = new Headers(res.headers);
        headers.delete("content-length");
        return new Response(html, { status: res.status, headers });
      });
    }
    return route(req, url, apps[name]);
  }

  return promise;
}

// A request for an app, at the root of the URL space it's served in.
async function route(req, url, { uiDir, server }) {
  if (!uiDir) return server.handle(req, url); // (an app that couldn't start: why)
  if (req.method === "GET" && url.pathname === "/") return staticFile(uiDir, "index.html");
  if (req.method === "GET" && url.pathname.startsWith("/ui/")) return staticFile(uiDir, url.pathname.slice(4));
  if (req.method === "GET" && url.pathname.startsWith("/engine/ui/")) return staticFile(KIT_DIR, url.pathname.slice(11));
  if (req.method === "GET" && url.pathname.startsWith("/themes/")) return themeFile(url.pathname.slice(8));
  if (req.method === "GET" && url.pathname === "/engine/styles") return themeEvents();
  if (url.pathname === "/engine/clipboard") { // the desktop's clipboard (clipboard.js)
    if (req.method === "GET") return text(200, await readClipboard());
    if (req.method === "PUT") return await writeClipboard(await req.text()), json({ ok: true });
  }
  return (await server.handle(req, url)) ?? text(404, "Not found");
}
