// Windows through salir (~/Projects/salir: github.com/navnlaus/salir): Chromium
// (CEF) drawing each page in a window of its own, driven through its --control
// channel (JSON lines on its stdin and stdout). One salir for all the engine's
// windows, started with the first, with a profile of its own
// (~/.local/state/phil/salir; a throwaway one for incognito, or while another
// engine's salir still has it: the user asked first, for the browser, on the
// desktop's notifications, whether to close that one's windows instead). One on
// a temporary profile meanwhile, the real one free again: a second salir on it,
// for the windows opened from then on (the browser's with its logins: no
// restart needed); the temporary one let go as its last window closes. With no windows left for IDLE_MS, a background
// engine's salir is closed (it starts again with the next window).
//
// A window's address carries its server's session token (the server sets its
// cookie): it goes to salir over the pipe, not on a command line others can
// read. The servers' certificate (tls.js) is given to salir to trust, that one
// alone. Pages talk to the engine through window.salir (kit.js): "ready", "close",
// "open", "tell".
//
// A page can ask for another app's window over itself (kit.js openOver: phil's
// videos, in videoplayer's own window): on Hyprland it goes in the page's
// window's tile, as if inside it, till it's taken out (hyprland.js); the page
// hears what it tells (tellParent) and when it's closed.
//
// The window's class (Wayland app id), for window rules: the app's (phil,
// phil-choose, phil-incognito...). Windows are Chromium's own (salir's direct
// ones), but an app's that hold embeds (videoplayer: mpv under the page), which
// are composited; salir has phil's mpv plugin (native/salir-mpv) for those.

import { join } from "@std/path";
import { createPlacer } from "./hyprland.js";
import { chromiumFlags, engineSettings } from "./engine-settings.js";

const IDLE_MS = 10 * 60 * 1000; // salir, with no windows, closed after this (a background engine's)

// Whether process `pid` is running. (kill -0, not /proc/<pid>: Deno refuses that without
// every permission, and the engine hasn't them: it would seem never to be.)
const alive = (pid) => new Deno.Command("kill", { args: ["-0", String(pid)], stdin: "null", stdout: "null", stderr: "null" }).output().then((o) => o.success, () => false);
const isProgram = (path) => Deno.stat(path).then((s) => s.isFile && (s.mode ?? 0o111) & 0o111, () => false);

/** salir's program: PHIL_SALIR, else on PATH (install.sh's: ~/.local/bin/salir). Null when there's none. */
export async function findSalir() {
  const set = Deno.env.get("PHIL_SALIR");
  if (set) return (await isProgram(set)) ? set : null;
  const home = Deno.env.get("HOME") ?? "/";
  for (const dir of [...(Deno.env.get("PATH") ?? "").split(":"), join(home, ".local/bin")]) {
    if (dir && await isProgram(join(dir, "salir"))) return join(dir, "salir");
  }
  return null;
}

/** phil's mpv plugin for salir: PHIL_SALIR_MPV, else installed (~/.local/lib/phil), else built here. */
async function findMpvPlugin() {
  const home = Deno.env.get("HOME") ?? "/";
  const candidates = [Deno.env.get("PHIL_SALIR_MPV"), join(home, ".local/lib/phil/salir-mpv.so"), new URL("../native/salir-mpv/salir-mpv.so", import.meta.url).pathname];
  for (const path of candidates) {
    if (path && await Deno.stat(path).then((s) => s.isFile, () => false)) return path;
  }
  return null;
}

/**
 * The engine's windows, in salir (`program`, from findSalir). run() resolves
 * once it quits.
 */
export function createApp({ name, program, ephemeral = false, keepRunning = false, trustCertificate = null, trace = () => {}, onOpenRequest = () => {}, onWebPopup = () => {} }) {
  const runtime = Deno.env.get("XDG_RUNTIME_DIR") || "/tmp";
  const stateHome = Deno.env.get("XDG_STATE_HOME") || join(Deno.env.get("HOME") ?? "/", ".local/state");
  const tempDir = join(runtime, `phil-salir-${Deno.pid}`);
  const ownProfile = ephemeral ? join(tempDir, "profile") : join(stateHome, "phil", "salir");
  // The salirs running (each {send, closed, pid, exited, temporary, told}, once it's said it's
  // ready): one on the profile, or one on a temporary one while another's salir has the profile,
  // or both (the profile free again: the windows opened since on it).
  let sessions = [];
  let starting = null;
  let nextWindow = 1, retiring = false, stopped = false, idleTimer = 0;
  const windows = new Map(); // id -> { appId, opener?, request? } of the windows open (opener: the window that asked for it)
  const placer = createPlacer();
  const { promise: done, resolve: finish } = Promise.withResolvers();

  // The salir a window opens in (`forBrowser`: the browser's: the profile's logins matter to it):
  // the one on the profile; none, one started on it if it's free; if another engine's salir has
  // it, the one on a temporary profile (started if there's none; the browser's: the user asked
  // first whether to close that one's windows instead, or told once why it has no logins).
  // (One at a time: a start waits for the one before. The browser's question is asked before its
  // turn, not in it: unanswered (two minutes), it held every other window back, the file manager's.)
  function start(forBrowser = false) {
    const asked = forBrowser ? question() : Promise.resolve(false);
    const next = asked.then((asked) => {
      const turn = (starting ?? Promise.resolve()).catch(() => {}).then(() => pick(forBrowser, asked));
      starting = turn;
      turn.finally(() => starting === turn && (starting = null)).catch(() => {});
      return turn;
    });
    return next;
  }

  // The browser's, with another's salir on the profile and none of this engine's to go in: asked
  // whether to close that one's windows (closed, if so). Whether it was asked. (One question, however
  // many windows wait on it.)
  let asking = null;
  function question() {
    return asking ??= (async () => {
      if (ephemeral || sessions.some((x) => !x.closed && !x.quitting)) return false;
      await going(false);
      const holder = await inUse(ownProfile);
      if (!holder) return false;
      if (await askToClose(holder)) await closeHolder(holder);
      return true;
    })().catch(() => false).finally(() => (asking = null));
  }

  // One of this engine's told to quit, not gone yet (salir takes up to 5 s over it): waited for. A
  // window given to it was lost with it; and it was "another's salir on the profile" itself.
  async function going(temporary) {
    const s = sessions.find((x) => x.quitting && !x.closed && x.temporary === temporary);
    if (s) await Promise.race([s.exited, new Promise((r) => setTimeout(r, 7000))]);
  }

  async function pick(forBrowser, asked = false) {
    const live = sessions.filter((x) => !x.closed && !x.quitting);
    const own = live.find((x) => !x.temporary), temp = live.find((x) => x.temporary);
    if (own) return own;
    await going(false);
    const holder = ephemeral ? null : await inUse(ownProfile);
    if (!holder) return await launch(ownProfile, false);
    if (temp) {
      if (forBrowser && !temp.told) {
        temp.told = true;
        new Deno.Command("notify-send", { args: ["--app-name", "phil", "--", "This browser window has a temporary profile", "An older phil still has your browser profile (logins) open. Close all phil windows and open the browser again to have it."], stdin: "null", stdout: "null", stderr: "null" }).spawn();
      }
      return temp;
    }
    trace("profile in use by another salir: a temporary one");
    await going(true);
    const t = await launch(join(tempDir, "profile"), true);
    t.told = asked;
    return t;
  }

  // salir started on `profile` (`temporary`: not the engine's own, another's salir had that).
  async function launch(profile, temporary) {
    await Deno.mkdir(tempDir, { recursive: true, mode: 0o700 });
    await Deno.mkdir(profile, { recursive: true, mode: 0o700 }).catch(() => {});
    const plugin = await findMpvPlugin();
    trace(plugin ? `mpv plugin: ${plugin}` : "no mpv plugin");
    const args = ["--control", "--data", profile, ...(plugin ? ["--plugin", `mpv=${plugin}`] : [])];
    // "sharedTextures": false in phil's settings: pages' frames through memory, not
    // shared on the GPU (salir's SALIR_SHARED_TEXTURES=0: slower; for a driver that
    // misbehaves with them).
    // "webgpu", "chromiumFlags": Chromium's switches (SALIR_CHROMIUM_FLAGS, the environment's too).
    const settings = await engineSettings();
    const shared = settings.sharedTextures, flags = chromiumFlags(settings);
    trace(shared ? "pages' frames shared on the GPU" : "pages' frames through memory (sharedTextures: false)");
    if (flags) trace(`Chromium's switches: ${flags}`);
    const env = { ...(shared ? {} : { SALIR_SHARED_TEXTURES: "0" }), ...(flags ? { SALIR_CHROMIUM_FLAGS: flags } : {}) };
    const child = new Deno.Command(program, { args, env, stdin: "piped", stdout: "piped", stderr: "inherit" }).spawn();
    const writer = child.stdin.getWriter();
    const encoder = new TextEncoder();
    const { promise: ready, resolve: isReady } = Promise.withResolvers();
    const s = {
      closed: false,
      temporary,
      told: false,
      quitting: false, // (told to quit: no window's given to it from then on)
      send: (command) => (s.closed ? Promise.resolve() : writer.write(encoder.encode(JSON.stringify(command) + "\n")).catch(() => {})),
      quit: () => ((s.quitting = true), s.send({ quit: true })),
    };
    // Its events, a line each.
    (async () => {
      let pending = "";
      const decoder = new TextDecoder();
      try {
        for await (const chunk of child.stdout) {
          pending += decoder.decode(chunk, { stream: true });
          for (let nl; (nl = pending.indexOf("\n")) !== -1;) {
            const line = pending.slice(0, nl);
            pending = pending.slice(nl + 1);
            let event;
            try {
              event = JSON.parse(line);
            } catch {
              continue;
            }
            if (event.ready) isReady();
            else onEvent(event);
          }
        }
      } catch { /* gone */ }
    })();
    child.status.then(() => {
      s.closed = true;
      isReady();
      sessions = sessions.filter((x) => x !== s);
      for (const [id, w] of windows) if (w.s === s) windows.delete(id);
      trace(`salir gone${temporary ? " (the temporary profile's)" : ""}`);
      if (!sessions.length && (!keepRunning || retiring)) stop();
    });
    s.exited = child.status;
    s.pid = child.pid;
    // (One that never says it's ready, hung as it starts: ended, not waited for for good, every
    // window after it with it.)
    let late = 0;
    const inTime = await Promise.race([ready.then(() => true), new Promise((r) => (late = setTimeout(() => r(false), 60_000)))]);
    clearTimeout(late);
    if (!inTime) {
      try {
        child.kill("SIGKILL");
      } catch { /* gone */ }
      throw new Error("it didn't start in a minute");
    }
    if (s.closed) throw new Error("it stopped as it started");
    if (trustCertificate) await s.send({ trust_certificate: trustCertificate });
    if (s.closed) throw new Error("it stopped as it started"); // (gone meanwhile: not one to give windows to)
    trace(`salir started: ${program}${temporary ? " (a temporary profile)" : ""}`);
    sessions.push(s);
    return s;
  }

  // The running salir that has `dir` (CEF's SingletonLock in it: "<host>-<pid>", that pid alive): its
  // pid, or null.
  async function inUse(dir) {
    const lock = await Deno.readLink(join(dir, "SingletonLock")).catch(() => null);
    const pid = /-(\d+)$/.exec(lock ?? "")?.[1];
    if (!pid || !await alive(pid)) return null;
    // (And a salir: a lock left by a crash or a power cut names a pid that's another program's after a
    // restart, which then "had the profile", and was the one killed by "Close them".)
    // (By ps: Deno reads no other process's /proc without every permission.)
    const ps = await new Deno.Command("ps", { args: ["-o", "comm=", "-p", pid], stdin: "null", stdout: "piped", stderr: "null" }).output().catch(() => null);
    return !ps?.success || new TextDecoder().decode(ps.stdout).trim() === "salir" ? pid : null;
  }

  // The profile held by an older phil's salir (`pid`: one retired, its windows still open, or left
  // over, stuck): the user told, on the desktop's notifications, and asked whether to close its
  // windows (else this phil's browser has a temporary profile: no logins, none kept). True: close.
  async function askToClose(pid) {
    let timer = 0;
    try {
      const child = new Deno.Command("notify-send", {
        args: ["--app-name", "phil", "--urgency", "critical", "--wait", "--action", "close=Close them", "--action", "keep=Keep them",
          "--", "An older phil still has the browser's profile open",
          "Its windows are still open (maybe stuck). Close them, and this phil's browser has your logins. Keep them, and it has a temporary profile: no logins, and none it makes kept."],
        stdin: "null", stdout: "piped", stderr: "null",
      }).spawn();
      // (Not answered in two minutes: none, and the question taken away with its notify-send, which
      // waited on for good: an answer given later did nothing.)
      timer = setTimeout(() => {
        try {
          child.kill("SIGINT");
        } catch { /* gone */ }
      }, 120_000);
      const out = await child.output();
      const answer = out.success ? new TextDecoder().decode(out.stdout).trim() : "";
      trace(`profile in use by salir ${pid}: asked, ${answer || "no answer"}`);
      return answer === "close";
    } catch {
      return false; // (no notify-send)
    } finally {
      clearTimeout(timer);
    }
  }

  // That salir closed: asked (it closes its windows, ends at most 5 s later), else killed.
  async function closeHolder(pid) {
    const signal = (sig) => new Deno.Command("kill", { args: [`-${sig}`, String(pid)], stdin: "null", stdout: "null", stderr: "null" }).output().catch(() => {});
    const gone = async (ms) => {
      for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 200))) if (!(await alive(pid))) return true;
      return false;
    };
    // (Still the salir with the profile, each time: the question may have waited two minutes.)
    if (await inUse(ownProfile) !== pid) return;
    await signal("TERM");
    if (await gone(8000) || await inUse(ownProfile) !== pid) return;
    trace(`salir ${pid} didn't close: killed`);
    await signal("KILL");
    await gone(3000);
  }

  function onEvent(event) {
    // A window salir couldn't open ("window 3: …", before any "opened"): none, as if closed. Kept
    // among the open ones, an engine waiting for its last window to close never ended.
    const failed = event.error && /^window (\S+): /.exec(String(event.error))?.[1];
    if (failed && windows.has(failed) && !windows.get(failed).opened) {
      console.error(`${name}: salir: ${event.error}`);
      event = { closed: failed };
    }
    if (event.opened) {
      const w = windows.get(event.opened);
      if (w) w.opened = true;
    } else if (event.closed) {
      const w = windows.get(event.closed);
      windows.delete(event.closed);
      if (w?.request && windows.has(w.opener)) windows.get(w.opener).s.send({ send: { window: w.opener, message: { phil: "closed", request: w.request } } });
      trace(`window ${event.closed} closed`);
      // (A salir on a temporary profile (the real one another's then) with no windows left: let go at
      // once, so the next window has the real one if it's free by then, its logins.)
      if (w?.s.temporary && ![...windows.values()].some((x) => x.s === w.s) && (windows.size > 0 || (keepRunning && !retiring))) w.s.quit();
      if (windows.size > 0) return;
      if (!keepRunning || retiring) return void stop();
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => windows.size === 0 && !starting && sessions.forEach((x) => x.quit()), IDLE_MS);
    } else if (event.message) {
      // A page's window.salir.send(): {phil: "ready", detail?} or {phil: "close"} (kit.js).
      const { window, message } = event.message;
      if (message?.phil === "ready") trace(`page ${window} ready ${message.detail ?? ""}`);
      else if (message?.phil === "close") windows.get(window)?.s.send({ close: window });
      else if (message?.phil === "unsaved") {
        // (A page of it, an editor's, has changes not saved, or no more: unsaved().)
        const w = windows.get(window);
        if (w) (w.unsaved ??= new Set())[message.on ? "add" : "delete"](String(message.who));
      }
      else if (message?.phil === "open") onOpenRequest(window, message); // (another app's window over this one: kit.js openOver)
      else if (message?.phil === "tell") tellOpener(window, message.message); // (kit.js tellParent)
      else if (message?.phil === "detach" || message?.phil === "attach") {
        // Out of the Hyprland group it's in, or back in it (its page's Detach, Attach).
        const title = windows.get(window)?.attached, back = message.phil === "attach";
        (back ? placer.reattach(title) : placer.detach(title)).then((ok) => {
          windows.get(window)?.s.send({ send: { window, message: { phil: back ? "attached" : "detached", ok } } });
        });
      }
    } else if (event.popup) {
      // A link a web page's own window (openWebWindow) opens elsewhere: the app's to open (a tab).
      if (windows.get(event.popup.window)?.web) onWebPopup(event.popup.url);
    } else if (event.error) console.error(`${name}: salir: ${event.error}`);
  }

  // To the window `id` was opened over (its page's openOver), what `id`'s page tells it.
  function tellOpener(id, message) {
    const w = windows.get(id);
    if (w?.request && windows.has(w.opener)) windows.get(w.opener).s.send({ send: { window: w.opener, message: { phil: "told", request: w.request, message } } });
  }

  async function stop() {
    if (stopped) return;
    stopped = true;
    clearTimeout(idleTimer);
    await Promise.all(sessions.splice(0).filter((s) => !s.closed).map(async (s) => {
      await s.quit();
      // (Done with its profile; one still going 5 s after it was told (its pages closing: a stream
      // playing), ended: the next engine (a restart's) has the profile, not a question about it.)
      const gone = await Promise.race([s.exited.then(() => true), new Promise((r) => setTimeout(() => r(false), 5000))]);
      if (!gone && s.pid) {
        trace("salir didn't quit in 5 s: ended");
        try {
          Deno.kill(s.pid, "SIGKILL");
        } catch { /* gone */ }
        await Promise.race([s.exited, new Promise((r) => setTimeout(r, 1000))]);
      }
    }));
    await Deno.remove(tempDir, { recursive: true }).catch(() => {}); // (incognito's profile, a borrowed one)
    finish();
  }

  // Stopped by a signal: salir closed, the temporary folder gone. (One an engine that
  // died left behind is gone at the next start: those of engines no longer running.)
  // (Its engine's own way out then (run() over): what it cleans up as it ends was left, incognito's
  // thumbnails among it, when this exited by itself.)
  let signalled = false;
  for (const signal of ["SIGTERM", "SIGINT"]) Deno.addSignalListener(signal, () => ((signalled = true), stop().then(() => Deno.unrefTimer(setTimeout(() => Deno.exit(0), 5000)))));
  (async () => {
    for await (const e of Deno.readDir(runtime)) {
      const pid = /^phil-salir-(\d+)$/.exec(e.name)?.[1];
      if (pid && pid !== String(Deno.pid) && !(await alive(pid))) {
        await Deno.remove(join(runtime, e.name), { recursive: true }).catch(() => {});
      }
    }
  })().catch(() => {});

  trace("app created");

  return {
    get windowCount() {
      return windows.size;
    },

    /** How many windows have changes not saved (their pages say: kit.js unsaved). */
    unsaved() {
      return [...windows.values()].filter((w) => w.unsaved?.size).length;
    },

    /** Ended by a signal (SIGTERM, SIGINT), not by its windows or a request. */
    get signalled() {
      return signalled;
    },

    /**
     * Opens a window on `url` (an app's server's, with its session token), its class `appId`;
     * `embeds`: composited (its page can hold embeds), not Chromium's own; `over`: { opener,
     * request }, asked for by window `opener`'s page, over it (kit.js openOver).
     */
    async openWindow(url, { appId, embeds = false, over = null }) {
      if (stopped) return;
      // (Over another window: in its salir, Hyprland's group with it.)
      let s = over && windows.get(over.opener)?.s;
      try {
        s = s && !s.closed ? s : await start(/^phil-browser/.test(appId)); // (the browser's: its logins in the profile)
      } catch (err) {
        return console.error(`${name}: couldn't start salir (${program}): ${err.message}`);
      }
      clearTimeout(idleTimer);
      const id = String(nextWindow++);
      windows.set(id, { appId, opener: over?.opener, request: over?.request, s });
      const title = over ? await placer.attach({ pid: s.pid }) : null;
      if (!windows.has(id)) return; // (its salir gone meanwhile)
      if (title) {
        windows.get(id).attached = title; // (Detach: its page's button, which ?attached=1 shows)
        const u = new URL(url);
        u.searchParams.set("attached", "1");
        url = u.href;
      }
      // (files: its page may have local files as File objects, salir.files: phil's files dragged out as files.)
      await s.send({ open: { id, url, app_id: appId, direct: !embeds, files: true, ...(title ? { initial_title: title } : {}) } });
      trace(`window ${id} opened`);
    },

    /** A web page in a window of its own, Chromium's (no compositing: as fast as in Chrome; no
     *  browser around it), in the browser's salir and its web profile `profile` (its logins; a
     *  private window's "private-…": in memory). What it opens elsewhere: onWebPopup. */
    async openWebWindow(url, { appId, profile = "default" }) {
      if (stopped) return;
      let s;
      try {
        s = await start(true);
      } catch (err) {
        return console.error(`${name}: couldn't start salir (${program}): ${err.message}`);
      }
      clearTimeout(idleTimer);
      const id = String(nextWindow++);
      windows.set(id, { appId, s, web: true });
      await s.send({ open: { id, url, app_id: appId, direct: true, web: profile } });
      trace(`window ${id} opened (a web page's own: ${url})`);
    },

    /** A small see-through window on `url`, `width`×`height`, its class `appId` (floated, moved by
     *  its app through Hyprland: a tab dragged out of a window); its page closes it. */
    async openFloat(url, { appId, width, height }) {
      if (stopped) return;
      let s;
      try {
        s = await start();
      } catch {
        return;
      }
      const id = String(nextWindow++);
      windows.set(id, { appId, s });
      await s.send({ open: { id, url, app_id: appId, width, height, background: [0, 0, 0, 0], initial_title: "phil tab" } });
    },

    /** Stop once the open windows are closed (a newer phil takes over). */
    retire() {
      retiring = true;
      if (windows.size === 0) stop();
    },

    quit() {
      stop();
    },

    run() {
      return done;
    },
  };
}
