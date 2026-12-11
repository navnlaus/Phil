// A terminal kept apart from the engine (phil's terminal panel): its shell on a
// pseudo-terminal, in a process of its own (phil-engine --term-host), detached,
// on a Unix socket in a folder of the profile's (instance.js). The engine
// connects to it to show it; one that's been put in the background (Super+<)
// goes on running with no one connected, through the engine's restarts too, as
// screen's and tmux's sessions do, and a restarted engine finds it by its
// socket. What it last wrote (up to MAX_REPLAY) is kept, and given to whoever
// connects, before what follows: the screen as it was, the scrollback too.
//
// Frames both ways: a type byte (DATA: terminal bytes; JSON: a message) and a
// length (u32, big-endian). The first from a client says what it wants:
//   {attach: true}  the terminal: the replay, {replayed: true, atPrompt, keep}
//                   (atPrompt: the shell's at its prompt, nothing else runs
//                   there; keep: it's one in the background), then the rest;
//                   then {resize: [cols, rows]}, {keep: true} (in the background:
//                   goes on when this client goes), {ack: bytes} (how much of the DATA
//                   sent it its page has gone through: the shell's output waits while
//                   much of it hasn't been; never said, an older page: no waiting), and
//                   DATA as input. Another
//                   client that attaches takes it over (the one before hears
//                   {taken: true}).
//   {info: true}    {info: {id, pid, command, cwd, started, attached, keep, keptAt,
//                   title, titleAt, typed, typedAt}} (title: the last one the
//                   program in the foreground set, OSC 0/2: Claude Code's is
//                   its session's name; typed: the last line Enter was pressed
//                   on since it started, {line} from the panel: over ssh, the
//                   command run there)
//   {kill: true}    the shell hung up, the host gone
//   {name}          its name, given (the sidebar's Rename; "": none), in info's
// Not kept, the host ends when its client goes (the panel closed, the window,
// the engine); in any case when the shell does.

import { join } from "@std/path";
import { Pty } from "./pty.js";

export const DATA = 0;
export const JSON_FRAME = 1;
const MAX_REPLAY = 12 << 20; // bytes of output kept for a client that attaches (vu's pictures and pages too)

/** A frame's bytes. */
export function frame(type, payload) {
  const body = type === JSON_FRAME ? new TextEncoder().encode(JSON.stringify(payload)) : payload;
  const out = new Uint8Array(5 + body.length);
  out[0] = type;
  new DataView(out.buffer).setUint32(1, body.length);
  out.set(body, 5);
  return out;
}

/** The frames read from `conn`, as {type, data} (data: bytes, or the message). */
export async function* frames(conn) {
  let pending = new Uint8Array(0);
  for await (const chunk of conn.readable) {
    const joined = new Uint8Array(pending.length + chunk.length);
    joined.set(pending);
    joined.set(chunk, pending.length);
    pending = joined;
    // (Each frame taken where it is, what's left copied once a chunk: not all that's left copied
    // again for every frame, a terminal's replay of small ones gigabytes of it.)
    let at = 0;
    while (pending.length - at >= 5) {
      const length = new DataView(pending.buffer, pending.byteOffset + at).getUint32(1);
      if (pending.length - at < 5 + length) break;
      const type = pending[at], body = pending.slice(at + 5, at + 5 + length);
      at += 5 + length;
      yield { type, data: type === JSON_FRAME ? JSON.parse(new TextDecoder().decode(body)) : body };
    }
    pending = pending.subarray(at);
  }
}

// What a process runs and where (ps, readlink: Deno reads no /proc/<pid> of
// another process without every permission).
async function run(cmd, args) {
  const out = await new Deno.Command(cmd, { args, stdin: "null", stdout: "piped", stderr: "null" }).output().catch(() => null);
  return out?.success ? new TextDecoder().decode(out.stdout).trim() : "";
}

// Of process `pid`, in one read (one cat: the hosts in the background are each asked every few
// seconds): the system's uptime, its /proc stat, and its arguments as it was given them (its /proc
// cmdline: NUL between them).
async function readProcess(pid) {
  const out = await new Deno.Command("cat", { args: ["/proc/uptime", `/proc/${pid}/stat`, `/proc/${pid}/cmdline`], stdin: "null", stdout: "piped", stderr: "null" }).output().catch(() => null);
  const text = out ? new TextDecoder().decode(out.stdout) : "";
  const a = text.indexOf("\n"), b = a < 0 ? -1 : text.indexOf("\n", a + 1);
  if (b < 0) return { uptime: a < 0 ? "" : text.slice(0, a), stat: undefined, argv: [] }; // (it's gone)
  return { uptime: text.slice(0, a), stat: text.slice(a + 1, b), argv: text.slice(b + 1).split("\0").filter((x, i, all) => x || i < all.length - 1) };
}

/** The host itself: `job` from the engine (apps/phil/server.js). Runs till the shell's gone. */
export async function termHost({ id, dir, command, cwd, env = {}, cols = 80, rows = 24 }) {
  await Deno.mkdir(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `${id}.sock`);
  // (A socket left by a host of this id that died: taken away, or this one can't listen there.)
  await Deno.connect({ transport: "unix", path }).then((c) => c.close(), (err) => err instanceof Deno.errors.ConnectionRefused && Deno.remove(path).catch(() => {}));
  const pty = new Pty(command, { cwd, env, cols, rows });
  const started = Date.now();
  const listener = Deno.listen({ transport: "unix", path });
  await Deno.chmod(path, 0o600).catch(() => {});
  let client = null; // { conn, send }
  let keep = false, keptAt = 0; // (keptAt: when first put in the background, its place among them)
  const replay = []; // [{chunk, osc}] (osc: it starts inside an OSC sequence, 1, just after an ESC in one, 2, or after an ESC, 3)
  let replaySize = 0;
  // Where in an OSC sequence (a picture's, a title's) the output is: a replay that starts
  // inside one (its start dropped) starts with one of its own, which takes the rest in.
  let osc = 0, esc = false;
  const noteOsc = (chunk) => {
    for (const b of chunk) {
      if (osc) osc = b === 0x07 || (osc === 2 && b === 0x5c) ? 0 : b === 0x1b ? 2 : 1;
      else if (esc) (osc = b === 0x5d ? 1 : 0), (esc = false);
      else esc = b === 0x1b;
    }
  };
  const OSC_RESUME = [null, "\x1b]5379;", "\x1b]5379;\x1b", "\x1b"].map((s) => s && new TextEncoder().encode(s));
  // The terminal's title, as programs set it (ESC ] 0 or 2 ; title BEL or ESC \), across chunks.
  let title = "", titleAt = 0, titleCarry = "";
  let typed = "", typedAt = 0; // ({line}: the line Enter was pressed on, as the panel showed it)
  let name = ""; // (given it: Rename)
  const decoder = new TextDecoder();
  const noteTitle = (chunk) => {
    const text = titleCarry + decoder.decode(chunk, { stream: true });
    // deno-lint-ignore no-control-regex
    for (const m of text.matchAll(/\x1b\][02];([^\x07\x1b]*)(?:\x07|\x1b\\)/g)) (title = m[1]), (titleAt = Date.now());
    const open = text.lastIndexOf("\x1b]");
    // deno-lint-ignore no-control-regex
    titleCarry = open !== -1 && !/\x07|\x1b\\/.test(text.slice(open)) ? text.slice(open).slice(-1024) : "";
  };

  const end = async () => {
    try {
      listener.close();
    } catch { /* closed */ }
    await Deno.remove(path).catch(() => {});
    if (env.PHIL_CD_FILE) await Deno.remove(env.PHIL_CD_FILE).catch(() => {});
    Deno.exit(0);
  };

  // The shell's output isn't read while its client's page has this much of it still to go through
  // (HIGH; read again under LOW): a flood (`yes`, a huge cat) piled up in the page, which stood still
  // and threw the rest away. Only a client that says how far it is ({ack}); with none, or one that
  // never says, it's read as it comes.
  const HIGH = 2 << 20, LOW = 512 << 10;
  let resume = null; // () => …: the output loop waits (called when its client's caught up, gone, or another)
  const goOn = () => {
    const go = resume;
    resume = null;
    go?.();
  };
  const sendData = (c, chunk) => {
    c.sent += chunk.length;
    c.send(frame(DATA, chunk));
  };

  // The shell gone, its terminal still held by something it left running (`server &`, then exit): no
  // end of its output comes, and the host stayed, a dead terminal in its panel. Ended a moment after
  // (what it last wrote read first).
  pty.exited.then(() => setTimeout(async () => {
    client?.send(frame(JSON_FRAME, { exited: true }));
    await client?.flushed;
    await end();
  }, 500));

  // The shell's output: kept (the last MAX_REPLAY bytes), and to the client.
  (async () => {
    for await (const chunk of pty.output()) {
      noteTitle(chunk);
      replay.push({ chunk, osc: osc || (esc ? 3 : 0) });
      noteOsc(chunk);
      replaySize += chunk.length;
      while (replaySize > MAX_REPLAY && replay.length > 1) replaySize -= replay.shift().chunk.length;
      if (client) sendData(client, chunk);
      while (client && client.acked !== null && client.sent - client.acked > HIGH) await new Promise((r) => (resume = r));
    }
    client?.send(frame(JSON_FRAME, { exited: true }));
    await client?.flushed;
    await end();
  })();

  for await (const conn of listener) {
    const writer = conn.writable.getWriter();
    const c = {
      conn,
      sent: 0, // DATA bytes sent it, and how many of them its page has gone through (null: never said)
      acked: null,
      flushed: Promise.resolve(),
      send(bytes) {
        this.flushed = this.flushed.then(() => writer.write(bytes)).catch(() => {});
      },
    };
    (async () => {
      let attached = false;
      try {
        for await (const { type, data } of frames(conn)) {
          if (type === DATA) {
            if (attached) await pty.write(data);
            continue;
          }
          if (data.info) {
            const pid = pty.child.pid;
            const fg = Number(await run("ps", ["-o", "tpgid=", "-p", String(pid)])) || pid; // the terminal's foreground process
            // The title, if it's the program's in the foreground: set since it started (not one the
            // shell set before it, at its prompt: ssh running a command there sets none).
            const [{ uptime, stat, argv }, cwd] = await Promise.all([readProcess(fg), run("readlink", [`/proc/${fg}/cwd`])]);
            const ticks = Number(stat?.slice(stat.lastIndexOf(")") + 2).split(" ")[19]); // (starttime, in 1/100 s since boot)
            const fgStarted = Date.now() - (parseFloat(uptime) - ticks / 100) * 1000;
            const since = (at) => !Number.isFinite(fgStarted) || at >= fgStarted;
            const info = {
              // (What it runs: its arguments, as ps has them; ps asked only of one with none: a kernel's, one gone.)
              id, pid, command: argv.length ? argv.join(" ").trim() : await run("ps", ["-o", "args=", "-p", String(fg)]), cwd, started, attached: !!client, keep, keptAt, name,
              argv, // (as given: quoting and all, for a script that runs it again)
              ...(since(titleAt) ? { title, titleAt } : { title: "" }),
              ...(since(typedAt) ? { typed, typedAt } : { typed: "" }),
            };
            c.send(frame(JSON_FRAME, { info }));
            await c.flushed;
            return conn.close();
          }
          if (data.kill) {
            pty.close();
            return conn.close();
          }
          if (typeof data.name === "string") {
            name = data.name.trim().slice(0, 200);
            return conn.close();
          }
          if (data.attach) {
            if (client) {
              const before = client;
              before.send(frame(JSON_FRAME, { taken: true }));
              before.flushed.then(() => {
                try {
                  before.conn.close(); // (taken over)
                } catch { /* gone */ }
              });
            }
            client = c;
            attached = true;
            goOn(); // (the one before, waited for: gone)
            if (replay[0]?.osc) sendData(c, OSC_RESUME[replay[0].osc]);
            for (const { chunk } of replay) sendData(c, chunk);
            const pid = pty.child.pid;
            const fg = Number(await run("ps", ["-o", "tpgid=", "-p", String(pid)])) || pid;
            c.send(frame(JSON_FRAME, { replayed: true, atPrompt: fg === pid, keep }));
          }
          if (data.resize) pty.resize(data.resize[0], data.resize[1]);
          if (typeof data.ack === "number") {
            c.acked = data.ack;
            if (c.sent - c.acked < LOW) goOn();
          }
          if (typeof data.line === "string") (typed = data.line), (typedAt = Date.now());
          if (data.keep !== undefined) {
            keep = !!data.keep;
            if (keep && !keptAt) keptAt = Date.now();
          }
        }
      } catch { /* gone */ }
      if (client !== c) {
        try {
          conn.close(); // (one that said what the host can't read, or just went)
        } catch { /* closed */ }
        return;
      }
      client = null;
      goOn(); // (no one to wait for)
      if (!keep) pty.close(); // (its output ends, and with it the host)
    })();
  }
}
