// The terminal panels' shells, each in a host of its own apart from the engine
// (engine/termhost.js), so one put in the background (Super+<) goes on without
// the window, and the engine: the sidebar's Processes list those, a click
// shows one in a terminal panel again. A restarted engine finds them by their
// sockets, in the profile's folder (its instance socket's, ".terms": incognito
// windows' and a --standalone or --browser run's go with them, never in the
// background).

import { join } from "@std/path";
import { engineCommand } from "../../engine/instance.js";
import { DATA, frame, frames, JSON_FRAME } from "../../engine/termhost.js";

const POLL_MS = 3000; // how often the ones in the background are looked at (what they run, still there)

// Claude Code sessions running here, each its claude.ai link (Remote Control's: its process's file,
// $CLAUDE_CONFIG_DIR/sessions/<pid>.json, "bridgeSessionId"), by the terminal they're in: each
// one's processes up to the terminal's (ps), as `pids` (a terminal's shell -> its id). Map of
// terminal id -> link.
export async function claudeLinks(pids) {
  const home = Deno.env.get("CLAUDE_CONFIG_DIR") || join(Deno.env.get("HOME") ?? "", ".claude");
  const sessions = [];
  try {
    for await (const e of Deno.readDir(join(home, "sessions"))) {
      if (!/^\d+\.json$/.test(e.name)) continue;
      const s = await Deno.readTextFile(join(home, "sessions", e.name)).then(JSON.parse).catch(() => null);
      if (s?.pid && /^session_\w+$/.test(s.bridgeSessionId ?? "")) sessions.push(s);
    }
  } catch { /* no Claude Code here */ }
  const links = new Map();
  if (!sessions.length || !pids.size) return links;
  const out = await new Deno.Command("ps", { args: ["-eo", "pid=,ppid="], stdin: "null", stdout: "piped", stderr: "null" }).output().catch(() => null);
  const parent = new Map((out ? new TextDecoder().decode(out.stdout) : "").trim().split("\n").map((l) => l.trim().split(/\s+/).map(Number)));
  for (const s of sessions) {
    for (let p = s.pid, n = 0; p > 1 && n < 64; p = parent.get(p), n++) {
      if (pids.has(p)) {
        links.set(pids.get(p), `https://claude.ai/code/${s.bridgeSessionId}`);
        break;
      }
    }
  }
  return links;
}

/**
 * `controlSocket`: the engine's (null: no instance, a --standalone or --browser run);
 * `onChange(list)`: the background ones changed (see list()).
 */
export function createTerms({ controlSocket, incognito, onChange = () => {} }) {
  const runtime = Deno.env.get("XDG_RUNTIME_DIR") || "/tmp";
  const persistent = !!controlSocket && !incognito;
  const dir = persistent ? controlSocket.replace(/\.sock$/, ".terms") : join(runtime, "phil", `terms-${Deno.pid}`);
  let background = []; // [{id, command, cwd, started, attached}]
  let timer = 0;

  const socketOf = (id) => join(dir, `${id}.sock`);
  // Their names (Rename…), by id: those of hosts gone left out as they're written again.
  // (A file half written, or not JSON: as if not there. Written whole, then put in place.)
  const readJson = (name, none) => Deno.readTextFile(join(dir, name)).then(JSON.parse).then((v) => (v && typeof v === "object" ? v : none), () => none);
  const writeJson = async (name, value) => {
    const tmp = join(dir, `${name}.${crypto.randomUUID().slice(0, 8)}.tmp`);
    await Deno.writeTextFile(tmp, JSON.stringify(value));
    await Deno.rename(tmp, join(dir, name));
  };
  const readNames = () => readJson("names.json", {}).then((names) => (Array.isArray(names) ? {} : names));
  const readOrder = (none = []) => readJson("order.json", none).then((order) => (Array.isArray(order) ? order : none));

  // A message to a host, and its answer (info), or null if it's not there.
  async function ask(id, message) {
    let conn;
    try {
      conn = await Deno.connect({ transport: "unix", path: socketOf(id) });
    } catch (err) {
      if (err instanceof Deno.errors.ConnectionRefused) await Deno.remove(socketOf(id)).catch(() => {}); // (its host died)
      return null;
    }
    try {
      const writer = conn.writable.getWriter();
      await writer.write(frame(JSON_FRAME, message));
      if (!message.info) return {};
      for await (const { type, data } of frames(conn)) if (type === JSON_FRAME && data.info) return data.info;
      return null;
    } catch {
      return null;
    } finally {
      try {
        conn.close();
      } catch { /* closed */ }
    }
  }

  // The hosts kept in the background with no one showing them.
  // (One look at a time, and one timer: asked for again meanwhile, it looks once more after; two chains
  // of them went on side by side for good, each a connect a host and a ps every 3 s.)
  let looking = false, again = false;
  async function look() {
    clearTimeout(timer);
    timer = 0;
    if (!persistent) return;
    if (looking) return void (again = true);
    looking = true;
    try {
      await lookNow();
    } catch (err) {
      console.error(`phil: the terminals in the background: ${err.message}`);
    } finally {
      looking = false;
    }
    if (again) (again = false), lookSoon(0);
    else if (background.length && !timer) timer = setTimeout(look, POLL_MS);
  }
  async function lookNow() {
    const ids = [];
    try {
      for await (const e of Deno.readDir(dir)) if (e.name.endsWith(".sock")) ids.push(e.name.slice(0, -5));
    } catch { /* none yet */ }
    const infos = await Promise.all(ids.map((id) => ask(id, { info: true })));
    // (Shown in a panel too: their places, Alt+2 on, stay theirs.) In the order they were
    // dragged to (order.json), else the one they went there in.
    const order = await readOrder();
    const names = await readNames();
    const rank = (i) => (order.includes(i.id) ? order.indexOf(i.id) : order.length);
    const kept = infos.filter((i) => i?.keep);
    const links = await claudeLinks(new Map(kept.filter((i) => i.pid).map((i) => [i.pid, i.id])));
    const now = kept.sort((a, b) => rank(a) - rank(b) || a.keptAt - b.keptAt).map(({ id, command, cwd, started, attached, title, titleAt, typed, typedAt, name, argv }) => ({ id, command, cwd, started, attached, title, titleAt, typed, typedAt, name: names[id] ?? name ?? "", argv, link: links.get(id) ?? null }));
    if (JSON.stringify(now) !== JSON.stringify(background)) {
      background = now;
      onChange(background);
    }
  }
  const lookSoon = (ms = 200) => {
    clearTimeout(timer);
    timer = setTimeout(look, ms);
  };
  look();

  return {
    persistent,
    dir,

    /**
     * The ones in the background, in the order they went there: [{id, command (what runs
     * there now), cwd, started, attached (shown in a panel now), title (the terminal's, as
     * its programs set it), link (Claude Code's there: its session's on claude.ai, or null)}].
     */
    list: () => background,

    /**
     * A new host for a shell (`job`: termhost.js's, but its id and dir); resolves to its id
     * once it's listening.
     */
    async start(job) {
      const id = job.id ?? crypto.randomUUID();
      await Deno.mkdir(dir, { recursive: true, mode: 0o700 });
      // Detached (setsid: its own session, no signal of the engine's reaches it), on its own.
      const child = new Deno.Command("setsid", {
        args: [...engineCommand(), "--term-host", JSON.stringify({ ...job, id, dir })],
        stdin: "null",
        stdout: "null",
        stderr: "null",
      }).spawn();
      child.unref();
      for (let i = 0; i < 100; i++) {
        if (await Deno.stat(socketOf(id)).then(() => true, () => false)) return id;
        await new Promise((r) => setTimeout(r, 30));
      }
      throw new Error("the terminal's host didn't start");
    },

    /**
     * Connected to host `id`'s terminal: `onData(bytes)`, `onMessage(msg)` ({replayed},
     * {exited}), `onClose()`. Returns { write(bytes), send(msg), close() }, or null if
     * there's no such host.
     */
    async attach(id, { onData, onMessage, onClose }) {
      let conn;
      try {
        conn = await Deno.connect({ transport: "unix", path: socketOf(id) });
      } catch {
        return null;
      }
      const writer = conn.writable.getWriter();
      let writing = Promise.resolve();
      const put = (bytes) => (writing = writing.then(() => writer.write(bytes)).catch(() => {}));
      put(frame(JSON_FRAME, { attach: true }));
      (async () => {
        try {
          for await (const { type, data } of frames(conn)) type === DATA ? onData(data) : onMessage(data);
        } catch { /* gone */ }
        onClose();
        lookSoon();
      })();
      lookSoon();
      return {
        write: (bytes) => put(frame(DATA, bytes)),
        send: (message) => put(frame(JSON_FRAME, message)),
        close() {
          writing.then(() => {
            try {
              conn.close();
            } catch { /* closed */ }
            lookSoon();
          });
        },
      };
    },

    /** Their order (`ids`, dragged in the sidebar): kept, for every window and engine. */
    async setOrder(ids) {
      if (!persistent) return;
      await writeJson("order.json", ids.map(String));
      lookSoon(0);
    },

    /** Names one in the background ("": its own name again, what runs there): names.json, by its id. */
    async rename(id, name) {
      if (!persistent) return;
      const names = await readNames();
      const given = String(name ?? "").trim().slice(0, 200);
      if (given) names[id] = given;
      else delete names[id];
      await writeJson("names.json", names);
      lookSoon(0);
    },

    /** One put at the end of their order (phil --background's: added back last). */
    async last(id) {
      if (!persistent) return;
      const order = await readOrder(background.map((b) => b.id));
      await writeJson("order.json", [...order.filter((o) => o !== id), id]);
      lookSoon(0);
    },

    /** Ends one in the background (its shell hung up). */
    async kill(id) {
      await ask(id, { kill: true });
      lookSoon();
    },

    /** Looked at again soon (one was just put in the background). */
    refresh: lookSoon,
  };
}
