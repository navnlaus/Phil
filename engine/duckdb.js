// DuckDB, through its C API (libduckdb.so: Arch's duckdb package) and Deno's FFI:
// a database file, and SQL on it with parameters ($1, $2... or ?), its rows as
// objects. Synchronous, as node:sqlite is (phil's stores are small).
//
//   const db = openDuckDB(path)          // (":memory:" for one in memory)
//   db.exec("CREATE TABLE IF NOT EXISTS t (a INTEGER, b VARCHAR)")
//   db.run("INSERT INTO t VALUES (?, ?)", 1, "x")      // rows changed
//   db.all("SELECT * FROM t WHERE a > ?", 0)           // [{a: 1, b: "x"}]
//   db.get("SELECT count(*) AS n FROM t")              // {n: 1}, or undefined
//   db.close()
//
// Values: numbers (integers within 2^53 as numbers, beyond as BigInt), strings,
// booleans, null; a column of another type comes as its text (a TIMESTAMP's
// "2026-11-26 01:02:03"). Only one process may have a database open for
// writing: a second open of it fails (DuckDBError), for its caller to handle.

const LIBRARY = Deno.env.get("PHIL_LIBDUCKDB") || "libduckdb.so";

const SYMBOLS = {
  duckdb_open: { parameters: ["buffer", "buffer"], result: "i32" },
  duckdb_connect: { parameters: ["pointer", "buffer"], result: "i32" },
  duckdb_disconnect: { parameters: ["buffer"], result: "void" },
  duckdb_close: { parameters: ["buffer"], result: "void" },
  duckdb_query: { parameters: ["pointer", "buffer", "buffer"], result: "i32" },
  duckdb_prepare: { parameters: ["pointer", "buffer", "buffer"], result: "i32" },
  duckdb_prepare_error: { parameters: ["pointer"], result: "pointer" },
  duckdb_destroy_prepare: { parameters: ["buffer"], result: "void" },
  duckdb_bind_varchar: { parameters: ["pointer", "u64", "buffer"], result: "i32" },
  duckdb_bind_int64: { parameters: ["pointer", "u64", "i64"], result: "i32" },
  duckdb_bind_double: { parameters: ["pointer", "u64", "f64"], result: "i32" },
  duckdb_bind_boolean: { parameters: ["pointer", "u64", "bool"], result: "i32" },
  duckdb_bind_null: { parameters: ["pointer", "u64"], result: "i32" },
  duckdb_execute_prepared: { parameters: ["pointer", "buffer"], result: "i32" },
  duckdb_result_error: { parameters: ["buffer"], result: "pointer" },
  duckdb_row_count: { parameters: ["buffer"], result: "u64" },
  duckdb_column_count: { parameters: ["buffer"], result: "u64" },
  duckdb_rows_changed: { parameters: ["buffer"], result: "u64" },
  duckdb_column_name: { parameters: ["buffer", "u64"], result: "pointer" },
  duckdb_column_type: { parameters: ["buffer", "u64"], result: "i32" },
  duckdb_value_is_null: { parameters: ["buffer", "u64", "u64"], result: "bool" },
  duckdb_value_int64: { parameters: ["buffer", "u64", "u64"], result: "i64" },
  duckdb_value_double: { parameters: ["buffer", "u64", "u64"], result: "f64" },
  duckdb_value_boolean: { parameters: ["buffer", "u64", "u64"], result: "bool" },
  duckdb_value_varchar: { parameters: ["buffer", "u64", "u64"], result: "pointer" },
  duckdb_destroy_result: { parameters: ["buffer"], result: "void" },
  duckdb_free: { parameters: ["pointer"], result: "void" },
};

// DuckDB's types (duckdb.h's DUCKDB_TYPE): how a column's values are read.
const BOOLEAN = 1, INTEGERS = new Set([2, 3, 4, 5, 6, 7, 8, 9]), DOUBLES = new Set([10, 11]);
const RESULT_SIZE = 48; // (duckdb_result: six pointer-sized fields)

let lib = null;
function library() {
  if (!lib) {
    try {
      lib = Deno.dlopen(LIBRARY, SYMBOLS).symbols;
    } catch (err) {
      throw new DuckDBError(`DuckDB isn't installed (${LIBRARY}: ${err.message}); on Arch: pacman -S duckdb`);
    }
  }
  return lib;
}

export class DuckDBError extends Error {}

const encoder = new TextEncoder();
const cstr = (s) => encoder.encode(String(s) + "\0");
const read = (ptr) => (ptr ? new Deno.UnsafePointerView(ptr).getCString() : "");
const handleOf = (slot) => Deno.UnsafePointer.create(new BigUint64Array(slot.buffer)[0]);

/** The database at `path` (made if it isn't there), and a connection to it. */
export function openDuckDB(path) {
  const d = library();
  const dbSlot = new Uint8Array(8), connSlot = new Uint8Array(8);
  if (d.duckdb_open(cstr(path), dbSlot) !== 0) throw new DuckDBError(`DuckDB couldn't open ${path} (in use by another program?)`);
  if (d.duckdb_connect(handleOf(dbSlot), connSlot) !== 0) {
    d.duckdb_close(dbSlot);
    throw new DuckDBError(`DuckDB couldn't connect to ${path}`);
  }
  return new Database(dbSlot, connSlot);
}

class Database {
  #db;
  #conn;
  #statements = new Map(); // SQL -> its prepared statement (a slot holding it): writes' only

  constructor(dbSlot, connSlot) {
    this.#db = dbSlot;
    this.#conn = connSlot;
  }

  /** SQL without parameters (several statements, ;-separated). */
  exec(sql) {
    const d = library();
    const result = new Uint8Array(RESULT_SIZE);
    const state = d.duckdb_query(this.#connection(), cstr(sql), result);
    try {
      if (state !== 0) throw new DuckDBError(read(d.duckdb_result_error(result)) || "DuckDB: the query failed");
    } finally {
      d.duckdb_destroy_result(result);
    }
  }

  /** Rows changed. */
  run(sql, ...params) {
    return this.#execute(sql, params, (r) => Number(library().duckdb_rows_changed(r)));
  }

  all(sql, ...params) {
    return this.#execute(sql, params, rowsOf);
  }

  get(sql, ...params) {
    return this.all(sql, ...params)[0];
  }

  /** `fn` in a transaction: committed if it returns, rolled back if it throws. */
  transaction(fn) {
    this.exec("BEGIN TRANSACTION");
    try {
      const value = fn();
      this.exec("COMMIT");
      return value;
    } catch (err) {
      this.exec("ROLLBACK");
      throw err;
    }
  }

  close() {
    const d = library();
    for (const slot of this.#statements.values()) d.duckdb_destroy_prepare(slot);
    this.#statements.clear();
    if (this.#conn) d.duckdb_disconnect(this.#conn), d.duckdb_close(this.#db);
    this.#conn = this.#db = null;
  }

  #connection() {
    if (!this.#conn) throw new DuckDBError("DuckDB: closed");
    return handleOf(this.#conn);
  }

  // Its prepared statement (a slot holding it), and whether it's kept for the next time. A query's
  // isn't: DuckDB plans it by the tables' statistics as they are then, and a plan kept past their
  // change reads them wrong (a string column sorted, planned while its table was empty: its
  // strings read back cut short, as numbers: "127.0.0.1" as "9").
  #prepared(sql) {
    let slot = this.#statements.get(sql);
    if (slot) return { slot, kept: true };
    const d = library();
    slot = new Uint8Array(8);
    if (d.duckdb_prepare(this.#connection(), cstr(sql), slot) !== 0) {
      const message = read(d.duckdb_prepare_error(handleOf(slot)));
      d.duckdb_destroy_prepare(slot);
      throw new DuckDBError(message || `DuckDB couldn't prepare: ${sql}`);
    }
    const kept = !/^\s*(SELECT|WITH|FROM|VALUES|DESCRIBE|SHOW|SUMMARIZE|PRAGMA|EXPLAIN|\()/i.test(sql);
    if (kept) this.#statements.set(sql, slot);
    return { slot, kept };
  }

  #execute(sql, params, take) {
    const d = library();
    const { slot, kept } = this.#prepared(sql);
    try {
      const stmt = handleOf(slot);
      params.forEach((v, i) => bind(stmt, i + 1, v));
      const result = new Uint8Array(RESULT_SIZE);
      const state = d.duckdb_execute_prepared(stmt, result);
      try {
        if (state !== 0) throw new DuckDBError(read(d.duckdb_result_error(result)) || "DuckDB: the statement failed");
        return take(result);
      } finally {
        d.duckdb_destroy_result(result);
      }
    } finally {
      if (!kept) d.duckdb_destroy_prepare(slot);
    }
  }
}

function bind(stmt, i, v) {
  const d = library();
  const n = BigInt(i);
  let state;
  if (v === null || v === undefined) state = d.duckdb_bind_null(stmt, n);
  else if (typeof v === "boolean") state = d.duckdb_bind_boolean(stmt, n, v);
  else if (typeof v === "bigint") state = d.duckdb_bind_int64(stmt, n, v);
  else if (typeof v === "number") state = Number.isInteger(v) ? d.duckdb_bind_int64(stmt, n, BigInt(v)) : d.duckdb_bind_double(stmt, n, v);
  else state = d.duckdb_bind_varchar(stmt, n, cstr(v instanceof Date ? v.toISOString() : v));
  if (state !== 0) throw new DuckDBError(`DuckDB: parameter ${i} couldn't be given (${typeof v})`);
}

function rowsOf(result) {
  const d = library();
  const rows = Number(d.duckdb_row_count(result)), cols = Number(d.duckdb_column_count(result));
  const columns = [];
  for (let c = 0; c < cols; c++) columns.push({ name: read(d.duckdb_column_name(result, BigInt(c))), type: d.duckdb_column_type(result, BigInt(c)) });
  const out = new Array(rows);
  for (let r = 0; r < rows; r++) {
    const row = {};
    const R = BigInt(r);
    columns.forEach(({ name, type }, c) => {
      const C = BigInt(c);
      if (d.duckdb_value_is_null(result, C, R)) return void (row[name] = null);
      if (type === BOOLEAN) row[name] = d.duckdb_value_boolean(result, C, R);
      else if (INTEGERS.has(type)) {
        const v = d.duckdb_value_int64(result, C, R);
        row[name] = typeof v === "bigint" && v <= BigInt(Number.MAX_SAFE_INTEGER) && v >= BigInt(Number.MIN_SAFE_INTEGER) ? Number(v) : v;
      } else if (DOUBLES.has(type)) row[name] = d.duckdb_value_double(result, C, R);
      else {
        const p = d.duckdb_value_varchar(result, C, R);
        row[name] = read(p);
        if (p) d.duckdb_free(p);
      }
    });
    out[r] = row;
  }
  return out;
}
