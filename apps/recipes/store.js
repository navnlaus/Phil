// recipes' database: the recipes (their name, servings, where they're from,
// the ingredients as pasted and as read: ui/ingredients.js, the steps), in
// PostgreSQL (phil's own server: the "recipes" schema; engine/postgres.js). phil's phone
// link reads it too (link.js: the app's Recipes). Incognito: read, never written.
// (From SQLite (recipes.sqlite, before): taken in the first time, the file kept, renamed.)
import { join } from "@std/path";
import { openPostgres } from "../../engine/postgres.js";
import { pgServer } from "../../engine/pgserver.js";
import { fromSqlite } from "../../engine/pgmigrate.js";
import { parse, VERSION } from "./ui/ingredients.js";

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS recipes (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, servings TEXT, source TEXT,
    text TEXT NOT NULL DEFAULT '', ingredients TEXT NOT NULL DEFAULT '[]', parsed INTEGER NOT NULL DEFAULT 0,
    steps TEXT, created BIGINT NOT NULL, updated BIGINT NOT NULL);
  CREATE TABLE IF NOT EXISTS kv (name TEXT PRIMARY KEY, value TEXT); -- view (how the page was left)
`;

/** Where it was: $XDG_DATA_HOME/phil/recipes.sqlite (SQLite's, before PostgreSQL). */
export function recipesFile() {
  const data = Deno.env.get("XDG_DATA_HOME") ?? join(Deno.env.get("HOME") ?? "/", ".local", "share");
  return join(data, "phil", "recipes.sqlite");
}

// (One connection for the process, however many Recipes are made: the phone link makes one a request.)
let shared = null;
function connection() {
  if (!shared) {
    shared = openPostgres({ socket: pgServer(), database: "phil", schema: "recipes" });
    shared.exec(SCHEMA);
  }
  return shared;
}

export class Recipes {
  #db;
  #write;

  constructor(file = recipesFile(), { write = true } = {}) {
    this.#write = write;
    this.#db = connection();
    if (write) fromSqlite(file, this.#db, ["recipes", "kv"], { name: "recipes" });
  }

  /** Every recipe: [{id, name, servings, source, text, ingredients, steps, created, updated}], by name. */
  list() {
    let rows;
    try {
      rows = this.#db.prepare("SELECT * FROM recipes").all();
    } catch {
      return []; // (read-only, and none made yet)
    }
    return rows.map((r) => this.#recipe(r)).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
  }

  get(id) {
    const r = this.#db.prepare("SELECT * FROM recipes WHERE id = ?").get(id);
    return r ? this.#recipe(r) : null;
  }

  // Its ingredients as read; read again if they were read by an older ingredients.js (and kept so, when it can).
  #recipe(r) {
    let ingredients = JSON.parse(r.ingredients || "[]");
    if (r.parsed !== VERSION) {
      ingredients = parse(r.text);
      if (this.#write) this.#db.prepare("UPDATE recipes SET ingredients = ?, parsed = ? WHERE id = ?").run(JSON.stringify(ingredients), VERSION, r.id);
    }
    return { id: r.id, name: r.name, servings: r.servings, source: r.source, text: r.text, ingredients, steps: r.steps, created: r.created, updated: r.updated };
  }

  /** {id?, name, servings, source, text, steps}: added (no id) or changed. The recipe, as it's kept. */
  save({ id = null, name, servings = null, source = null, text = "", steps = null }) {
    if (!this.#write) throw new Error("Incognito: recipes aren't saved");
    const old = id ? this.#db.prepare("SELECT created FROM recipes WHERE id = ?").get(id) : null;
    if (id && !old) throw Object.assign(new Error("No such recipe"), { status: 404 });
    id ??= crypto.randomUUID();
    const now = Date.now(), clean = (s) => (String(s ?? "").trim() || null);
    this.#db.prepare(`INSERT INTO recipes VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET name = excluded.name, servings = excluded.servings,
      source = excluded.source, text = excluded.text, ingredients = excluded.ingredients, parsed = excluded.parsed, steps = excluded.steps, updated = excluded.updated`).run(
      id, clean(name) ?? "Untitled", clean(servings), clean(source), String(text ?? ""), JSON.stringify(parse(text)), VERSION, clean(steps), old?.created ?? now, now,
    );
    return this.get(id);
  }

  remove(id) {
    if (this.#write) this.#db.prepare("DELETE FROM recipes WHERE id = ?").run(id);
  }

  view() {
    try {
      return JSON.parse(this.#db.prepare("SELECT value FROM kv WHERE name = 'view'").get()?.value ?? "{}");
    } catch {
      return {};
    }
  }

  setView(view) {
    if (this.#write) this.#db.prepare("INSERT INTO kv VALUES ('view', ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value").run(JSON.stringify(view));
  }
}
