// phil's PostgreSQL servers (postgres.js connects to them), started when first needed, and left
// running for every engine and app after (no locks between them: each connects): yours,
// $XDG_DATA_HOME/phil/postgres, and a private one, in the runtime folder (tmpfs: memory, gone at
// logout), for private windows and incognito engines (a schema each, dropped as it's done).
// Each a server of yours alone: reached by its socket only ($XDG_RUNTIME_DIR/phil/pg,
// …/pg-private; no network), peer-authenticated (your user, as the socket says). Started
// synchronously (initdb the first time, then pg_ctl: a second or two), as a store's opened.
import { join } from "@std/path";

const env = (k) => Deno.env.get(k) || null;
const runtime = () => join(env("XDG_RUNTIME_DIR") ?? "/tmp", "phil"); // (as instance.js's: Deno.uid() needs --allow-sys, which the installed engine hasn't)
const user = () => env("USER") ?? env("LOGNAME") ?? "phil";
const PORT = "5432"; // (said to each program: a PGPORT in the environment isn't theirs)
const dataHome = () => env("XDG_DATA_HOME") ?? join(env("HOME") ?? "/", ".local/share");

/** Where a server is: its data, its socket's folder. */
export function pgPlaces(kind = "own") {
  return kind === "private"
    ? { data: join(runtime(), "pg-private", "data"), socket: join(runtime(), "pg-private") }
    : { data: join(dataHome(), "phil", "postgres"), socket: join(runtime(), "pg") };
}

const up = new Set(); // kinds known running (this process's)
// A start that failed, by kind: {at, error}. Not tried again for a while: each store opening tried it
// (up to half a minute, every app's server waiting), one after another.
const failed = new Map();
const AGAIN_MS = 30_000;

/** The server of `kind` running (started if it isn't): its socket's folder. (`again`: looked at
 *  whatever's known of it: a connection to it failed.) */
export function pgServer(kind = "own", { again = false } = {}) {
  const { data, socket } = pgPlaces(kind);
  if (!again && up.has(kind) && exists(join(socket, `.s.PGSQL.${PORT}`))) return socket;
  const before = failed.get(kind);
  if (before && Date.now() - before.at < AGAIN_MS) throw before.error;
  try {
    Deno.mkdirSync(socket, { recursive: true, mode: 0o700 });
    if (!answers(socket)) {
      if (exists(join(data, "PG_VERSION"))) sameVersion(kind, data);
      if (!exists(join(data, "PG_VERSION"))) init(data);
      start(kind, data, socket);
    } else if (!run("psql", ["-h", socket, "-p", PORT, "-U", user(), "-d", "phil", "-Atqc", "SELECT 1"]).ok) {
      // (Another engine's, just started, its database not made yet: made here, whichever's first.)
      makeDatabase(socket);
    }
  } catch (err) {
    failed.set(kind, { at: Date.now(), error: err });
    throw err;
  }
  failed.delete(kind);
  up.add(kind);
  return socket;
}

// The data's version (its PG_VERSION) the one installed: a newer PostgreSQL (a system update's) can't
// read an older one's, and its start fails for good. Yours: said, with what to do; the private one's
// (nothing kept in it): made again.
function sameVersion(kind, data) {
  let has;
  try {
    has = Deno.readTextFileSync(join(data, "PG_VERSION")).trim();
  } catch {
    return;
  }
  const now = /\(PostgreSQL\) (\d+)/.exec(run("pg_ctl", ["--version"]).text)?.[1];
  if (!now || !has || now === has) return;
  if (kind === "private") return Deno.removeSync(data, { recursive: true });
  throw new Error(`PostgreSQL's data (${data}) is version ${has}'s and the one installed is ${now}: it needs pg_upgrade (the Arch wiki's "Upgrading PostgreSQL")`);
}

// A postmaster.pid left by a crash or a power cut, its pid another program's after a restart:
// PostgreSQL takes that for a server still running there and won't start. Taken away if that pid's
// no postgres (one that's gone, PostgreSQL sees to itself).
function staleLock(data) {
  let pid;
  try {
    pid = Deno.readTextFileSync(join(data, "postmaster.pid")).split("\n")[0].trim();
  } catch {
    return;
  }
  if (!/^\d+$/.test(pid)) return;
  let ps;
  try {
    ps = new Deno.Command("ps", { args: ["-o", "comm=", "-p", pid], stdin: "null", stdout: "piped", stderr: "null" }).outputSync();
  } catch {
    return; // (no ps: left)
  }
  const comm = new TextDecoder().decode(ps.stdout).trim();
  if (!ps.success || !comm || comm === "postgres" || comm === "postmaster") return;
  try {
    Deno.removeSync(join(data, "postmaster.pid"));
    console.error(`PostgreSQL: a lock left behind (${data}/postmaster.pid: pid ${pid}, now ${comm}) taken away`);
  } catch { /* its start says */ }
}

function exists(p) {
  try {
    Deno.statSync(p);
    return true;
  } catch {
    return false;
  }
}

function run(cmd, args) {
  try {
    const out = new Deno.Command(cmd, { args, stdin: "null", stdout: "piped", stderr: "piped" }).outputSync();
    return { ok: out.success, text: new TextDecoder().decode(out.stderr).trim() || new TextDecoder().decode(out.stdout).trim() };
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) throw new Error(`PostgreSQL isn't installed (${cmd}); on Arch: pacman -S postgresql`);
    throw err;
  }
}

// Whether the server at `socket` takes connections.
const answers = (socket) => run("pg_isready", ["-q", "-h", socket, "-p", PORT, "-d", "phil"]).ok;

function init(data) {
  Deno.mkdirSync(data, { recursive: true, mode: 0o700 });
  const r = run("initdb", ["-D", data, "--auth=peer", "-U", user(), "--encoding=UTF8", "--locale=C.UTF-8", "--no-instructions"]);
  if (!r.ok && !exists(join(data, "PG_VERSION"))) throw new Error(`PostgreSQL's initdb failed: ${r.text.split("\n").pop()}`);
}

function start(kind, data, socket) {
  // (Socket only; few connections (phil's engines, its apps); the private one's on tmpfs: nothing
  // to make durable, nothing kept.)
  // (Its log: checkpoints not noted (a line or two every five minutes, for good); begun again once it's long.)
  const options = [`-k '${socket}'`, `-p ${PORT}`, "-c listen_addresses=''", "-c max_connections=40", "-c unix_socket_permissions=0700", "-c log_checkpoints=off"];
  if (kind === "private") options.push("-c fsync=off", "-c synchronous_commit=off", "-c full_page_writes=off");
  staleLock(data);
  const log = join(data, "server.log");
  try {
    if (Deno.statSync(log).size > 4 << 20) Deno.renameSync(log, `${log}.old`);
  } catch { /* none yet */ }
  const r = run("pg_ctl", ["-D", data, "-l", join(data, "server.log"), "-w", "-t", "20", "-o", options.join(" "), "start"]);
  // (Another engine starting it at the same moment: its, then; waited for.)
  for (let i = 0; !answers(socket); i++) {
    if (i >= 40) throw new Error(`PostgreSQL didn't start (${data}): ${r.text.split("\n").pop()}`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
  }
  makeDatabase(socket);
}

function makeDatabase(socket) {
  const db = run("createdb", ["-h", socket, "-p", PORT, "-U", user(), "phil"]);
  if (!db.ok && !/already exists/.test(db.text)) throw new Error(`PostgreSQL: phil's database couldn't be made: ${db.text}`);
}
