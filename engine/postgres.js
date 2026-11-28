// PostgreSQL, through libpq (Arch's postgresql-libs) and Deno's FFI: a connection to one of
// phil's own servers (pgserver.js: by its socket only), and SQL on it with parameters ($1, $2...
// or ?), its rows as objects. Synchronous, as duckdb.js and node:sqlite are: the engine's
// servers are on one thread, and phil's queries are small and quick.
//
//   const db = openPostgres({ socket, database: "phil", schema: "browser" })
//   db.exec("CREATE TABLE IF NOT EXISTS t (a INTEGER, b TEXT)")
//   db.run("INSERT INTO t VALUES (?, ?)", 1, "x")      // rows changed
//   db.all("SELECT * FROM t WHERE a > ?", 0)           // [{a: 1, b: "x"}]
//   db.get("SELECT count(*) AS n FROM t")              // {n: 1}, or undefined
//   db.listen("browser", (payload) => …); db.poll()    // NOTIFY's, as they've come
//   db.close()
//
// Values: numbers (integers within 2^53 as numbers, beyond as BigInt), strings, booleans, null;
// a column of another type comes as its text. A parameter's type is its value's (an integer:
// integer, or bigint past 2^31; a fraction: double precision; text; boolean); null's left to the
// query (`?::bigint IS NULL`, where nothing else says). No locks between processes: every engine's connection is
// the server's to serve, at once.

const LIBRARY = Deno.env.get("PHIL_LIBPQ") || "libpq.so.5";

const SYMBOLS = {
  PQconnectdb: { parameters: ["buffer"], result: "pointer" },
  PQstatus: { parameters: ["pointer"], result: "i32" },
  PQerrorMessage: { parameters: ["pointer"], result: "pointer" },
  PQfinish: { parameters: ["pointer"], result: "void" },
  PQexec: { parameters: ["pointer", "buffer"], result: "pointer" },
  PQexecParams: { parameters: ["pointer", "buffer", "i32", "buffer", "buffer", "buffer", "buffer", "i32"], result: "pointer" },
  PQresultStatus: { parameters: ["pointer"], result: "i32" },
  PQresultErrorMessage: { parameters: ["pointer"], result: "pointer" },
  PQntuples: { parameters: ["pointer"], result: "i32" },
  PQnfields: { parameters: ["pointer"], result: "i32" },
  PQfname: { parameters: ["pointer", "i32"], result: "pointer" },
  PQftype: { parameters: ["pointer", "i32"], result: "u32" },
  PQgetisnull: { parameters: ["pointer", "i32", "i32"], result: "i32" },
  PQgetvalue: { parameters: ["pointer", "i32", "i32"], result: "pointer" },
  PQcmdTuples: { parameters: ["pointer"], result: "pointer" },
  PQclear: { parameters: ["pointer"], result: "void" },
  PQconsumeInput: { parameters: ["pointer"], result: "i32" },
  PQnotifies: { parameters: ["pointer"], result: "pointer" },
  PQfreemem: { parameters: ["pointer"], result: "void" },
};

// (libpq's ConnStatusType, ExecStatusType.)
const CONNECTION_OK = 0, PGRES_COMMAND_OK = 1, PGRES_TUPLES_OK = 2;
// Types' OIDs (pg_type): how a column's values are read, and a parameter's given.
const BOOL = 16, INT8 = 20, INT2 = 21, INT4 = 23, OID = 26, FLOAT4 = 700, FLOAT8 = 701, NUMERIC = 1700, TEXT = 25;
const INTEGERS = new Set([INT8, INT2, INT4, OID]), DOUBLES = new Set([FLOAT4, FLOAT8, NUMERIC]);

export class PostgresError extends Error {}

let lib = null;
function library() {
  if (!lib) {
    try {
      lib = Deno.dlopen(LIBRARY, SYMBOLS).symbols;
    } catch (err) {
      throw new PostgresError(`libpq isn't installed (${LIBRARY}: ${err.message}); on Arch: pacman -S postgresql-libs`);
    }
  }
  return lib;
}

const encoder = new TextEncoder();
const cstr = (s) => encoder.encode(`${s}\0`);
const read = (p) => (p ? Deno.UnsafePointerView.getCString(p) : "");

/** A connection to the server whose socket's in `socket` (a folder), `database`, `schema` first. */
export function openPostgres({ socket, database = "phil", schema = null }) {
  const d = library();
  const quote = (v) => `'${String(v).replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;
  const conn = d.PQconnectdb(cstr(`host=${quote(socket)} dbname=${quote(database)} application_name='phil' connect_timeout=5`));
  if (!conn || d.PQstatus(conn) !== CONNECTION_OK) {
    const message = conn ? read(d.PQerrorMessage(conn)).trim() : "out of memory";
    if (conn) d.PQfinish(conn);
    throw new PostgresError(`PostgreSQL: ${message}`);
  }
  const db = new Postgres(conn);
  db.exec("SET client_min_messages = warning");
  if (schema) db.exec(`CREATE SCHEMA IF NOT EXISTS ${ident(schema)}; SET search_path TO ${ident(schema)}, public`);
  return db;
}

/** `name` as an identifier, quoted. */
export const ident = (name) => `"${String(name).replaceAll('"', '""')}"`;

class Postgres {
  #conn;
  #listeners = new Map(); // channel -> [fn]

  constructor(conn) {
    this.#conn = conn;
  }

  /** SQL without parameters (several statements, ;-separated). */
  exec(sql) {
    this.#result(library().PQexec(this.#connection(), cstr(sql)), () => null);
  }

  /** Rows changed. */
  run(sql, ...params) {
    return this.#execute(sql, params, (r) => Number(read(library().PQcmdTuples(r))) || 0);
  }

  all(sql, ...params) {
    return this.#execute(sql, params, rowsOf);
  }

  get(sql, ...params) {
    return this.all(sql, ...params)[0];
  }

  /** node:sqlite's way: `sql` once, run with its parameters: {all, get, run}. */
  prepare(sql) {
    return { all: (...p) => this.all(sql, ...p), get: (...p) => this.get(sql, ...p), run: (...p) => this.run(sql, ...p) };
  }

  /** `table` filled from `file` (the server reads it: it's yours): tab-separated, \N for null. */
  copyFrom(table, file, columns = null) {
    const cols = columns ? ` (${columns.map(ident).join(", ")})` : "";
    this.exec(`COPY ${table}${cols} FROM '${String(file).replaceAll("'", "''")}' WITH (FORMAT text)`);
  }

  /** `fn` in a transaction: committed if it returns, rolled back if it throws. */
  transaction(fn) {
    this.exec("BEGIN");
    try {
      const value = fn();
      this.exec("COMMIT");
      return value;
    } catch (err) {
      this.exec("ROLLBACK");
      throw err;
    }
  }

  /** NOTIFY on `channel` heard (each its payload), as poll() finds them. */
  listen(channel, fn) {
    if (!this.#listeners.has(channel)) {
      this.#listeners.set(channel, []);
      this.exec(`LISTEN ${ident(channel)}`);
    }
    this.#listeners.get(channel).push(fn);
  }

  /** `channel`'s listeners (every connection's, every engine's) told `payload`. */
  notify(channel, payload = "") {
    this.run("SELECT pg_notify(?, ?)", channel, String(payload));
  }

  /** The notifications come since: each to its channel's listeners. */
  poll() {
    if (!this.#conn || !this.#listeners.size) return;
    const d = library();
    d.PQconsumeInput(this.#conn);
    for (let n = d.PQnotifies(this.#conn); n; n = d.PQnotifies(this.#conn)) {
      // (PGnotify: relname, be_pid, extra: two pointers round an int.)
      const view = new Deno.UnsafePointerView(n);
      const channel = read(Deno.UnsafePointer.create(view.getBigUint64(0)));
      const payload = read(Deno.UnsafePointer.create(view.getBigUint64(16)));
      d.PQfreemem(n);
      for (const fn of this.#listeners.get(channel) ?? []) {
        try {
          fn(payload);
        } catch (err) {
          console.error(`postgres: a listener of ${channel} failed: ${err.message}`);
        }
      }
    }
  }

  close() {
    if (this.#conn) library().PQfinish(this.#conn);
    this.#conn = null;
  }

  #connection() {
    if (!this.#conn) throw new PostgresError("PostgreSQL: closed");
    return this.#conn;
  }

  // A result: its rows (`take`), or its error thrown; cleared either way.
  #result(res, take) {
    const d = library();
    if (!res) throw new PostgresError(`PostgreSQL: ${read(d.PQerrorMessage(this.#connection())).trim() || "no answer"}`);
    try {
      const status = d.PQresultStatus(res);
      if (status !== PGRES_COMMAND_OK && status !== PGRES_TUPLES_OK) throw new PostgresError(`PostgreSQL: ${read(d.PQresultErrorMessage(res)).trim()}`);
      return take(res);
    } finally {
      d.PQclear(res);
    }
  }

  #execute(sql, params, take) {
    const d = library();
    const text = placeholders(sql);
    const n = params.length;
    const types = new Uint32Array(Math.max(1, n)), values = new BigUint64Array(Math.max(1, n));
    const keep = []; // (the parameters' bytes, alive till the call's done)
    params.forEach((v, i) => {
      if (v === null || v === undefined) return; // (a null pointer: SQL's NULL, its type the query's)
      let s;
      if (typeof v === "boolean") (types[i] = BOOL), (s = v ? "t" : "f");
      else if (typeof v === "bigint") (types[i] = INT8), (s = String(v));
      // (An integer: integer if it fits, bigint if not: functions taking an integer (substr) take it.)
      else if (typeof v === "number") (types[i] = !Number.isInteger(v) ? FLOAT8 : Math.abs(v) < 2 ** 31 ? INT4 : INT8), (s = String(v));
      else (types[i] = TEXT), (s = v instanceof Date ? v.toISOString() : String(v));
      const bytes = cstr(s);
      keep.push(bytes);
      values[i] = BigInt(Deno.UnsafePointer.value(Deno.UnsafePointer.of(bytes)));
    });
    const res = d.PQexecParams(this.#connection(), cstr(text), n, new Uint8Array(types.buffer), new Uint8Array(values.buffer), null, null, 0);
    keep.length = 0;
    return this.#result(res, take);
  }
}

// `?`s as `$1`, `$2`... (not inside quotes: a string's, an identifier's).
function placeholders(sql) {
  if (!sql.includes("?")) return sql;
  let out = "", n = 0, quote = null;
  for (const ch of sql) {
    if (quote) {
      if (ch === quote) quote = null;
      out += ch;
    } else if (ch === "'" || ch === '"') (quote = ch), (out += ch);
    else if (ch === "?") out += `$${++n}`;
    else out += ch;
  }
  return out;
}

function rowsOf(res) {
  const d = library();
  const rows = d.PQntuples(res), cols = d.PQnfields(res);
  const columns = [];
  for (let c = 0; c < cols; c++) columns.push({ name: read(d.PQfname(res, c)), type: d.PQftype(res, c) });
  const out = new Array(rows);
  for (let r = 0; r < rows; r++) {
    const row = {};
    columns.forEach(({ name, type }, c) => {
      if (d.PQgetisnull(res, r, c)) return void (row[name] = null);
      const s = read(d.PQgetvalue(res, r, c));
      if (type === BOOL) row[name] = s === "t";
      else if (INTEGERS.has(type)) {
        const v = BigInt(s);
        row[name] = v <= BigInt(Number.MAX_SAFE_INTEGER) && v >= BigInt(Number.MIN_SAFE_INTEGER) ? Number(v) : v;
      } else if (DOUBLES.has(type)) row[name] = Number(s);
      else row[name] = s;
    });
    out[r] = row;
  }
  return out;
}
