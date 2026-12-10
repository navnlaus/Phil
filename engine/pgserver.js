// phil's PostgreSQL servers (postgres.js connects to them), started when first needed, and left
// running for every engine and app after (no locks between them: each connects): yours,
// $XDG_DATA_HOME/phil/postgres, and a private one, in the runtime folder (tmpfs: memory, gone at
// logout), for private windows and incognito engines (a schema each, dropped as it's done).
// Each a server of yours alone: reached by its socket only ($XDG_RUNTIME_DIR/phil/pg,
// …/pg-private; no network), peer-authenticated (your user, as the socket says). Started
// synchronously (initdb the first time, then pg_ctl: a second or two), as a store's opened.
import { join } from "@std/path";

const env = (k) => Deno.env.get(k) || null;
const runtime = () => join(env("XDG_RUNTIME_DIR") ?? `/run/user/${Deno.uid?.() ?? 1000}`, "phil");
const dataHome = () => env("XDG_DATA_HOME") ?? join(env("HOME") ?? "/", ".local/share");

/** Where a server is: its data, its socket's folder. */
export function pgPlaces(kind = "own") {
  return kind === "private"
    ? { data: join(runtime(), "pg-private", "data"), socket: join(runtime(), "pg-private") }
    : { data: join(dataHome(), "phil", "postgres"), socket: join(runtime(), "pg") };
}

const up = new Set(); // kinds known running (this process's)

/** The server of `kind` running (started if it isn't): its socket's folder. */
export function pgServer(kind = "own") {
  const { data, socket } = pgPlaces(kind);
  if (up.has(kind) && exists(join(socket, ".s.PGSQL.5432"))) return socket;
  Deno.mkdirSync(socket, { recursive: true, mode: 0o700 });
  if (!answers(socket)) {
    if (!exists(join(data, "PG_VERSION"))) init(data);
    start(kind, data, socket);
  }
  up.add(kind);
  return socket;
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
const answers = (socket) => run("pg_isready", ["-q", "-h", socket, "-d", "phil"]).ok;

function init(data) {
  Deno.mkdirSync(data, { recursive: true, mode: 0o700 });
  const user = env("USER") ?? env("LOGNAME") ?? "phil";
  const r = run("initdb", ["-D", data, "--auth=peer", "-U", user, "--encoding=UTF8", "--locale=C.UTF-8", "--no-instructions"]);
  if (!r.ok && !exists(join(data, "PG_VERSION"))) throw new Error(`PostgreSQL's initdb failed: ${r.text.split("\n").pop()}`);
}

function start(kind, data, socket) {
  // (Socket only; few connections (phil's engines, its apps); the private one's on tmpfs: nothing
  // to make durable, nothing kept.)
  const options = [`-k '${socket}'`, "-c listen_addresses=''", "-c max_connections=40", "-c unix_socket_permissions=0700"];
  if (kind === "private") options.push("-c fsync=off", "-c synchronous_commit=off", "-c full_page_writes=off");
  const r = run("pg_ctl", ["-D", data, "-l", join(data, "server.log"), "-w", "-t", "20", "-o", options.join(" "), "start"]);
  // (Another engine starting it at the same moment: its, then; waited for.)
  for (let i = 0; !answers(socket); i++) {
    if (i >= 40) throw new Error(`PostgreSQL didn't start (${data}): ${r.text.split("\n").pop()}`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
  }
  const db = createdb(socket);
  if (!db.ok && !/already exists/.test(db.text)) throw new Error(`PostgreSQL: phil's database couldn't be made: ${db.text}`);
}

const createdb = (socket) => run("createdb", ["-h", socket, "phil"]);
