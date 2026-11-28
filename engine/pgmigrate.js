// Data from before PostgreSQL (an SQLite file of an app's: node:sqlite's), taken in once: each
// table's rows put in the table of the same name (its columns by name; what's there already
// kept), then the file renamed (….migrated: kept, not read again). Big tables in pieces.
import { DatabaseSync } from "node:sqlite";

/** `file`'s `tables` into `db` (postgres.js's, its schema's): true if done or nothing to do. */
export function fromSqlite(file, db, tables, { name = "" } = {}) {
  try {
    Deno.statSync(file);
  } catch {
    return true;
  }
  let old;
  try {
    old = new DatabaseSync(file, { readOnly: true });
  } catch (err) {
    console.error(`${name || file}: its SQLite data not taken in (${err.message})`);
    return false;
  }
  try {
    db.transaction(() => {
      for (const table of tables) {
        let rows;
        try {
          rows = old.prepare(`SELECT * FROM ${table}`).all();
        } catch {
          continue; // (not there in that one)
        }
        for (let i = 0; i < rows.length; i += 5000) {
          const json = JSON.stringify(rows.slice(i, i + 5000), (_, v) => (typeof v === "bigint" ? Number(v) : v));
          db.run(`INSERT INTO ${table} SELECT * FROM json_populate_recordset(NULL::${table}, ?::json) ON CONFLICT DO NOTHING`, json);
        }
      }
    });
  } finally {
    old.close();
  }
  for (const end of ["", "-wal", "-shm"]) {
    try {
      Deno.renameSync(`${file}${end}`, `${file}.migrated${end}`);
    } catch { /* none */ }
  }
  console.error(`${name || file}: its data taken in from SQLite (${file}: kept, as ${file}.migrated)`);
  return true;
}
