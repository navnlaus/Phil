// phil-engine: runs the apps in apps/ (engine/apps.js) in one background
// process per profile (engine/instance.js), with their windows (salir.js: in
// salir, Chromium's) and servers (server.js).
//
//   phil-engine <app> [args]   open a window of the app; what the app commands
//                              (`phil`, `jsonedit`) run. The first one starts the
//                              engine in the background.
//   phil-engine --retire       every running engine stops taking new windows and
//                              exits once its windows are closed
//   phil-engine --install-themes  copies the built-in themes to ~/.config/phil/themes
//                              (engine/themes.js; scripts/install.sh runs it)
//   phil-engine --serve JSON   the background engine itself (internal)
//   phil-engine --term-host JSON  a terminal panel's shell, apart from the engine
//                              (termhost.js; internal)
//   phil-engine --vu FILE...   files shown in a terminal, to read (vu.js: phil's
//                              terminal's vu)
//
// Engine options, given with any app: --browser, --standalone, --quit (see
// HELP). Everything else on the command line is the app's.
import { join } from "@std/path";
import { APPS } from "./apps.js";
import { ask, engineCommand, socketDir, socketPath } from "./instance.js";
import { noteSelf } from "./notes.js";
import { localCertificate } from "./tls.js";

const NAME = "phil-engine";
const ENGINE_OPTIONS = ["--browser", "--standalone", "--quit", "--retire", "--install-themes"];

const HELP = `${NAME} — runs apps (${Object.keys(APPS).join(", ")}) in one background process

Usage: ${NAME} <app> [options] [arguments]
       ${NAME} --retire
       ${NAME} --install-themes

The app commands run \`${NAME} <app> ...\`; see \`<app> --help\` for theirs.

Engine options, with any app:
  --browser      Don't open a window; print the URL to open in a browser
  --standalone   Don't use or start the background engine: a process of its own
                 that exits when its window closes (handy for development)
  --quit         Stop the background engine (the one the app's options pick)
  --retire       Ask every running engine to stop taking new windows and exit once
                 its windows are closed, so the next launch runs a new build
  --install-themes
                 Copy the built-in themes to ~/.config/phil/themes, where they can
                 be edited (open windows follow edits); copies that were edited
                 are left alone
`;

// PHIL_TRACE=1 prints startup milestones (ms since the process started).
const trace = Deno.env.get("PHIL_TRACE")
  ? (label) => console.error(`${NAME}: ${performance.now().toFixed(0).padStart(5)}ms ${label}`)
  : () => {};
trace("main.js running");

if (Deno.args[0] === "--serve") {
  noteSelf("phil's engine", "Runs phil's apps (phil, the browser, the editors, the viewers...): each one's server, and their windows (salir, one for them all, its own processes under it). Started by the first window opened; ends with its last, or stays for those in the background (music, downloads).");
  await serve(JSON.parse(Deno.args[1]));
} else if (Deno.args[0] === "--term-host") {
  noteSelf("A terminal's host", "Keeps one of phil's terminals going (its shell, and what's running in it) apart from the engine, so it outlives phil's windows and the engine's restarts; the window shows it again when it's opened.");
  await (await import("./termhost.js")).termHost(JSON.parse(Deno.args[1]));
}
else if (Deno.args[0] === "--vu") await (await import("./vu.js")).vu(Deno.args.slice(1));
else await launch(Deno.args);

async function launch(argv) {
  const flags = new Set(argv.filter((a) => ENGINE_OPTIONS.includes(a)));
  const [name, ...args] = argv.filter((a) => !ENGINE_OPTIONS.includes(a));
  if (flags.has("--install-themes")) {
    const { installThemes, themesDir } = await import("./themes.js");
    const { copied, updated, removed, kept } = await installThemes();
    const list = (names) => names.join(", ");
    const done = [
      copied.length && `copied ${list(copied)}`,
      updated.length && `updated ${list(updated)}`,
      removed.length && `removed ${list(removed)} (no longer built in)`,
      kept.length && `kept your edited ${list(kept)} (this build's are in the source's themes/)`,
    ].filter(Boolean);
    console.log(`Themes in ${themesDir()}: ${done.join("; ") || "up to date"}`);
    Deno.exit(0);
  }
  if (flags.has("--retire")) {
    try {
      for await (const entry of Deno.readDir(socketDir())) {
        // (The engines' own: main.sock, incognito.sock, a profile's main-1a2b3c4d.sock; musicview's
        // mpv has its socket here too, which isn't asked.)
        if (/^(main|incognito)(-[0-9a-f]{8})?\.sock$/.test(entry.name)) await ask(join(socketDir(), entry.name), { retire: true }).catch(() => null);
      }
    } catch { /* no engine running */ }
    Deno.exit(0);
  }
  if (!name || !Object.hasOwn(APPS, name)) {
    if (name && name !== "--help" && name !== "-h") console.error(`${NAME}: no app called ${name}\n`);
    console.log(HELP);
    Deno.exit(!name || name === "--help" || name === "-h" ? 0 : 2);
  }

  const app = await APPS[name].launch();
  let parsed;
  try {
    parsed = app.parse(args, { cwd: Deno.cwd() });
  } catch (err) {
    console.error(`${name}: ${err.message}\nSee ${name} --help.`);
    Deno.exit(2);
  }
  if (parsed.help) {
    console.log(parsed.help);
    Deno.exit(0);
  }
  if (parsed.run) {
    await parsed.run();
    Deno.exit(0);
  }
  // (Handed to the running engine's app first, if it takes it: but not with --standalone or
  // --browser, which use no background engine.)
  const ownEngine = flags.has("--standalone") || flags.has("--browser");
  if (parsed.send && !ownEngine && (await ask(parsed.send.socket, parsed.send.message).catch(() => null))?.ok) Deno.exit(0);
  const profile = JSON.parse(JSON.stringify(parsed.profile ?? {})); // without the undefined values
  const request = {
    open: { app: parsed.app ?? name, ...parsed.open },
  };
  const socket = socketPath(profile);

  // A request for an app's server, no window (phil --background): to the engine, started (with
  // no window) if it's not running.
  // (Its answer's `say`, if any, printed: musicview's player, what it's playing.)
  if (parsed.control) {
    const CONTROL_MS = 20_000; // (musicview's player: mpv started for the first song)
    let answer = await ask(socket, parsed.control, CONTROL_MS).catch(() => null);
    if (!answer) {
      await startEngine({ profile, request: null }, socket);
      answer = await ask(socket, parsed.control, CONTROL_MS).catch(() => null);
    }
    if (answer?.say) console.log(answer.say);
    if (!answer?.ok) console.error(`${name}: ${answer?.error ?? "the engine didn't take it"}`);
    Deno.exit(answer?.ok ? 0 : 1);
  }

  if (flags.has("--quit")) {
    if (!await ask(socket, { quit: true })) console.log(`${NAME}: not running`), Deno.exit(0);
    // (Stopped once it no longer answers: it doesn't over changes not saved in a window, and says so there.)
    for (let i = 0; i < 40 && await ask(socket, { ping: true }, 500).catch(() => null); i++) await new Promise((r) => setTimeout(r, 150));
    const there = await ask(socket, { ping: true }, 500).catch(() => null);
    console.log(there ? `${NAME}: not stopped (a window with changes that aren't saved? It says so on the desktop)` : `${NAME}: stopped`);
    Deno.exit(there ? 1 : 0);
  }
  if (flags.has("--browser") || flags.has("--standalone")) {
    return serve({ profile, request, browser: flags.has("--browser"), standalone: flags.has("--standalone") });
  }
  // An engine is running: it opens the window, we're done (unless the app waits
  // for something of the window's: phil --choose, for the choice).
  if (await ask(socket, request)) {
    trace("handed to the running engine");
    await parsed.waitFor?.();
    Deno.exit(0);
  }
  await startEngine({ profile, request }, socket);
  await parsed.waitFor?.();
  Deno.exit(0);
}

// Starts the engine in the background, detached, with the request for its
// first window. Its output goes nowhere unless logging's on ("log": true in
// the settings, or PHIL_LOG=1): then to <socket>.log. Returns once it answers,
// so a failure to start is reported here.
// (`fatal`: the launcher's, which has nothing else to do; an engine starting the next one, its windows
// still open, hears of it instead: thrown.)
async function startEngine(job, socket, { fatal = true } = {}) {
  const failed = () => {
    if (fatal) Deno.exit(1);
    throw new Error("the engine didn't start");
  };
  await Deno.mkdir(socketDir(), { recursive: true, mode: 0o700 });
  const log = socket.replace(/\.sock$/, ".log");
  const logging = !!Deno.env.get("PHIL_LOG") || (await setting("log") === true && !job.profile?.incognito);
  if (!logging) await Deno.remove(log).catch(() => {}); // an earlier one's
  // Added to, not begun again: an engine retired, still writing it, wrote on at its old place (a hole of
  // zeros, its lines after the new one's). Begun again once it's long.
  else if ((await Deno.stat(log).catch(() => null))?.size > 4 << 20) await Deno.rename(log, `${log}.old`).catch(() => {});
  const command = [...engineCommand(), "--serve", JSON.stringify(job)];
  const child = new Deno.Command("sh", {
    args: ["-c", 'exec "$@" >>"$0" 2>&1', logging ? log : "/dev/null", ...command],
    stdin: "null",
    stdout: "null",
    stderr: "null",
    detached: true,
  }).spawn();
  child.unref();
  let exited = null;
  child.status.then((status) => (exited = status));
  trace("engine started");
  // (15 s by the clock: an engine there and not answering took each ask its own 5 s, 150 of them.)
  for (const end = Date.now() + 15_000; Date.now() < end;) {
    if (await ask(socket, { ping: true }, 1000).catch(() => null)) return trace("engine answered");
    if (exited?.success) return; // another engine started at the same moment and took the request
    if (exited) {
      if (!logging) console.error(`${NAME}: the engine stopped while starting; run with PHIL_LOG=1 to see why (${log})`);
      else {
        const output = await Deno.readTextFile(log).catch(() => "");
        console.error(`${NAME}: the engine stopped while starting (${log}):\n${output.trim().split("\n").slice(-15).join("\n")}`);
      }
      return failed();
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  console.error(`${NAME}: the engine didn't answer within 15 seconds; ${logging ? `see ${log}` : "run with PHIL_LOG=1 to see why"}`);
  return failed();
}

// The engine: its windows (salir) driven from this thread, the servers in a
// worker. Without --standalone or --browser it takes the profile's control
// socket and keeps running after its last window closes (incognito ones don't).
// One of the settings (~/.config/phil/settings.json): "log", the engine's
// output kept (startEngine).
async function setting(key) {
  const config = Deno.env.get("XDG_CONFIG_HOME") || join(Deno.env.get("HOME") ?? "/", ".config");
  return await Deno.readTextFile(join(config, "phil", "settings.json")).then((t) => JSON.parse(t)[key] ?? null).catch(() => null); // (not there, or not JSON: none)
}

async function serve({ profile = {}, request = null, browser = false, standalone = false }) {
  const instance = browser || standalone ? null : socketPath(profile);

  // HTTPS (for HTTP/2) for the engine's own windows (tls.js); a browser
  // (--browser) wouldn't trust the certificate, so plain HTTP there, and with PHIL_PLAIN_HTTP=1.
  const tls = browser || Deno.env.get("PHIL_PLAIN_HTTP") ? null : await localCertificate();
  trace(tls ? "certificate made" : "plain HTTP");

  const server = new Worker(new URL("./server.js", import.meta.url), { type: "module" });
  const early = [];
  const serverReady = new Promise((resolve, reject) => {
    // (A request on the control socket, taken before this thread's ready for it: kept, not dropped.)
    server.onmessage = (e) => (e.data?.urls ? resolve(e.data) : early.push(e.data));
    server.onerror = (e) => reject(e.error ?? new Error(e.message));
    server.postMessage({ profile, controlSocket: instance, tls });
  });

  const launchers = Object.fromEntries(
    await Promise.all(Object.entries(APPS).map(async ([name, app]) => [name, await app.launch()])),
  );
  // Windows: salir's (salir.js).
  const program = browser ? null : await import("./salir.js").then(async (m) => ({ module: m, path: await m.findSalir() }));
  if (program && !program.path) {
    console.error(`${NAME}: salir isn't installed (github.com/navnlaus/salir: make install; or PHIL_SALIR=its path)`);
    Deno.exit(1);
  }
  if (program) trace(`windows: ${program.path}`);
  const windows = program?.module.createApp({
    name: NAME,
    program: program.path,
    ephemeral: !!profile.incognito,
    keepRunning: !!instance && !profile.incognito,
    trustCertificate: tls?.cert,
    trace,
    // A page asking for another app's window over itself (kit.js openOver).
    onOpenRequest: (opener, { app, params, request }) => openWindow({ open: { ...params, app } }, { over: { opener, request } }),
    // (A link an app window (the browser's "Open as app window") opens elsewhere: a tab in the
    // browser's last window, or a browser window if none's open.)
    onWebPopup: async (url) => {
      const told = instance ? await ask(instance, { to: "browser", open: [url] }).catch(() => null) : null;
      if (!told?.ok) openWindow({ open: { app: "browser", urls: [url] } });
    },
  });

  const { urls, control } = await serverReady;
  // (Its socket's file, as it made it: on exit, taken away only if it's still that one: a newer
  // engine, started as this one was ending (a restart's, a launch's then), may have it now.)
  const socketInode = instance && control === "listening" ? (await Deno.lstat(instance).catch(() => null))?.ino ?? null : null;
  // (Its note again, with its apps' addresses: whoever lists processes can tell which app's page a
  // renderer of salir's runs: the System load page.)
  if (control !== "in-use") {
    noteSelf("phil's engine", "Runs phil's apps (phil, the browser, the editors, the viewers...): each one's server, and their windows (salir, one for them all, its own processes under it). Started by the first window opened; ends with its last, or stays for those in the background (music, downloads).", { apps: Object.fromEntries(Object.entries(urls).map(([app, u]) => [new URL(u).origin, app])) });
  }
  trace("servers listening");
  if (control === "in-use") {
    // Another engine started at the same moment and won: hand the request over.
    if (request && await ask(instance, request)) Deno.exit(0);
    console.error(`${NAME}: another engine is starting up; try again`);
    Deno.exit(1);
  }

  const cleanUp = () => Object.values(launchers).forEach((app) => app.cleanUp?.(profile));
  const windowUrl = ({ app, ...open }) => launchers[app].windowUrl(new URL(urls[app]), open).href;
  const openWindow = ({ open }, { over = null } = {}) => {
    const app = open?.app && Object.hasOwn(launchers, open.app) ? launchers[open.app] : null;
    if (!app || !urls[open.app]) return console.error(`${NAME}: no app called ${open?.app}`);
    // Its class: the app's, a variant's (phil --choose: phil-choose), incognito's.
    const appId = app.appId + (open.variant ? `-${open.variant}` : "") + (profile.incognito ? "-incognito" : "");
    // (A window that can't be opened is said, no more: unhandled, it ended the engine.)
    Promise.resolve().then(() => windows.openWindow(windowUrl(open), { appId, embeds: !!app.embeds, over }))
      .catch((err) => console.error(`${NAME}: ${open.app}'s window not opened: ${err.message}`));
  };

  if (profile.incognito) console.log(`${NAME}: incognito`);
  // Incognito: its log (what it said, paths among it) goes with it, however it exits.
  if (profile.incognito && instance) {
    addEventListener("unload", () => {
      try {
        Deno.removeSync(instance.replace(/\.sock$/, ".log"));
      } catch { /* gone */ }
    });
  }
  if (browser) {
    console.log(`${request.open.app}: open ${windowUrl(request.open)}`);
    server.onmessage = (e) => {
      if (!e.data.quit) return;
      cleanUp();
      Deno.exit(0);
    };
    for (const signal of ["SIGINT", "SIGTERM"]) {
      Deno.addSignalListener(signal, () => {
        cleanUp();
        Deno.exit(0);
      });
    }
    return;
  }

  // What reaches the control socket (the worker's): a window to open, retire, quit; and an
  // app's restart (phil's Preferences), its windows closed and a new engine opening `restart`.
  let retired = false, restart = null, handedOver = null;
  // What the apps hand on to the next engine (musicview's music: its player's), taken from the
  // servers once (what's handed is stopped here), and given to the engine on the socket once: the
  // newer one (`start`: started if there's none yet, as a retired engine's is (an install's): the
  // music's controls are the newer one's), or a restart's.
  let handing = null, musicHanded = null;
  const takeHandOver = () => handing ??= new Promise((resolve) => {
    handedOver = resolve;
    server.postMessage({ handOver: true });
    setTimeout(() => resolve(null), 3000);
  });
  const handMusicOn = ({ start = false } = {}) => musicHanded ??= takeHandOver().then(async (h) => {
    const music = h?.musicview;
    if (!music || !instance) return void trace("no music to hand over");
    if (start && !await ask(instance, { ping: true }).catch(() => null)) await startEngine({ profile, request: null }, instance, { fatal: false });
    const taken = await ask(instance, { to: "musicview", player: { cmd: "take-over", state: music } }, 20_000).catch(() => null);
    trace(taken?.ok ? "music handed over" : `music not handed over: ${taken?.error ?? "no engine took it"}`);
  }).catch((err) => trace(`music not handed over: ${err.message}`)); // (the next engine not starting: this one's windows stay)
  // Not stopped or restarted over changes not saved (an editor's window, its page says so): said
  // on the desktop, and left to be asked again once they're saved or let go. (Retiring waits for the
  // windows anyway; a signal doesn't ask.)
  const held = (what) => {
    const n = windows.unsaved();
    if (!n) return false;
    console.error(`${NAME}: not ${what}: ${n} window${n === 1 ? " has" : "s have"} changes not saved`);
    new Deno.Command("notify-send", { args: ["--app-name", "phil", "--", `phil wasn't ${what}`, `${n} window${n === 1 ? " has" : "s have"} changes that aren't saved. Save them or close ${n === 1 ? "it" : "them"}, then ask again.`], stdin: "null", stdout: "null", stderr: "null" }).output().catch(() => {});
    return true;
  };
  server.onmessage = ({ data }) => {
    if (data.handedOver) return handedOver?.(data.handedOver);
    const message = data.control;
    if (!message) return;
    if (message.open) openWindow(message);
    else if (message.float) {
      // {app, path, params, width, height}: its page, see-through, its class phil-tab-drag (Hyprland's
      // rule for it floating, unfocused: the app's).
      const { app, path, params = {}, width, height } = message.float;
      if (!urls[app]) return;
      const u = new URL(urls[app]);
      u.pathname = path;
      for (const [k, v] of Object.entries(params)) u.searchParams.set(k, String(v));
      windows.openFloat(u.href, { appId: "phil-tab-drag", width, height });
    }
    else if (message.appWindow) {
      // {url, profile}: a web page in a window of its own (the browser's "Open as app window").
      const { url, profile: web } = message.appWindow;
      if (/^(https?|file):/i.test(String(url))) windows.openWebWindow(String(url), { appId: `phil-app${profile.incognito ? "-incognito" : ""}`, profile: String(web || "default") });
    }
    else if (message.retire) {
      windows.retire(retired = true);
      handMusicOn({ start: true });
    }
    else if (message.quit) held("stopped") || windows.quit();
    // (Retired too: an install's done that, its Restart to update then; a newer engine has the
    // socket, or will.)
    else if (message.restart) {
      if (held("restarted")) return;
      restart = message.restart;
      windows.quit();
    }
  };
  for (const data of early.splice(0)) server.onmessage({ data });
  if (request) openWindow(request);
  await windows.run();
  trace("exiting");
  // (Ended by a signal: no next engine, nothing handed on; what follows is its cleaning up.)
  const next = !windows.signalled && (restart || retired) && instance;
  // Its music (and whatever else an app hands on) for the next engine: a restart's, or the newer one
  // that retired this one (its last window closed). Taken from the servers before they go.
  if (next) await takeHandOver(); // (the music stopped, before the next engine plays it)
  cleanUp();
  // A retired engine already gave up the socket, and a newer one may own the path now: taken away
  // only if it's still this one's (it took a newer engine's, which then couldn't be reached:
  // `browser --quit`, "not running"; a launch, another engine).
  if (instance && !retired && socketInode !== null) {
    try {
      if (Deno.lstatSync(instance).ino === socketInode) Deno.removeSync(instance);
    } catch { /* gone already */ }
  }
  if (restart && !windows.signalled) {
    server.terminate(); // (its ports given up for the new one's)
    // (Retired: the newer engine (the socket's) asked to open it; none there, one started.)
    const handed = retired && instance ? await ask(instance, restart).catch(() => null) : null;
    if (!handed) await startEngine({ profile, request: restart }, instance);
  }
  // (The next engine plays on from where this one was.)
  if (next) await handMusicOn();
  Deno.exit(0);
}
