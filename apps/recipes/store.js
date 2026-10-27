// recipes' database: the recipes (their name, servings, where they're from,
// the ingredients as pasted and as read: ui/ingredients.js, the steps), in
// SQLite (~/.local/share/phil/recipes.sqlite: yours, not a cache; node:sqlite,
// as mediaview's store.js). phil's phone link reads it too (link.js: the
// app's Recipes). Incognito: read, never written.
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "@std/path";
import { parse, VERSION } from "./ui/ingredients.js";

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS recipes (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, servings TEXT, source TEXT,
    text TEXT NOT NULL DEFAULT '', ingredients TEXT NOT NULL DEFAULT '[]', parsed INTEGER NOT NULL DEFAULT 0,
    steps TEXT, created INTEGER NOT NULL, updated INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS kv (name TEXT PRIMARY KEY, value TEXT); -- view (how the page was left)
`;

/** Where it is: $XDG_DATA_HOME/phil/recipes.sqlite. */
export function recipesFile() {
  const data = Deno.env.get("XDG_DATA_HOME") ?? join(Deno.env.get("HOME") ?? "/", ".local", "share");
  return join(data, "phil", "recipes.sqlite");
}

export class Recipes {
  #db;
  #write;

  constructor(file = recipesFile(), { write = true } = {}) {
    this.#write = write;
    try {
      if (write) Deno.mkdirSync(dirname(file), { recursive: true });
      this.#db = new DatabaseSync(file, { readOnly: !write });
      this.#db.exec("PRAGMA busy_timeout = 3000;" + (write ? "PRAGMA journal_mode = WAL;" + SCHEMA : ""));
    } catch {
      this.#db = new DatabaseSync(":memory:"); // (none yet, or a folder that can't be written: this session's)
      this.#db.exec(SCHEMA);
    }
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
    this.#db.prepare("INSERT OR REPLACE INTO recipes VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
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
    if (this.#write) this.#db.prepare("INSERT OR REPLACE INTO kv VALUES ('view', ?)").run(JSON.stringify(view));
  }
}
