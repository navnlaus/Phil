// IMDb's datasets (https://developer.imdb.com/non-commercial-datasets/, for
// personal and non-commercial use), downloaded (into ~/.cache/phil/imdb, gone once read) and
// kept in PostgreSQL (phil's own server: the "imdb" schema), for the Media view (media.js): what a
// video file is, matched on this computer, so nothing says what's in the
// library. Titles, years, runtimes, genres, IMDb ratings and votes, and every
// episode of every show. Downloaded when asked (Media view → Update), built in a
// worker (imdb-build.js) so the server keeps answering meanwhile.
import { join } from "@std/path";
import { openPostgres } from "../../engine/postgres.js";
import { pgServer } from "../../engine/pgserver.js";

const env = (name) => Deno.env.get(name) || null;
export const imdbDir = () => join(env("XDG_CACHE_HOME") ?? join(env("HOME") ?? "/", ".cache"), "phil", "imdb");
const sqliteFile = () => join(imdbDir(), "imdb.sqlite"); // (where it was, before PostgreSQL: converted)

// Titles as they're compared: lower case, no accents or punctuation, "&" as "and".
export function norm(s) {
  return String(s).normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/&/g, " and ").replace(/['’`]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
}

let db = null;
let building = null; // {phase, done, total} while updating
let failed = null;

let built = undefined; // (when the one there was built: ms; null, none)
function open() {
  if (!db) db = openPostgres({ socket: pgServer(), database: "phil", schema: "imdb" });
  if (built === undefined) {
    built = db.get("SELECT 1 AS x FROM information_schema.tables WHERE table_schema = 'imdb' AND table_name = 'meta'") ? Number(db.get("SELECT built FROM meta").built) : null;
    // (In SQLite still, from before: converted, not downloaded again.)
    if (built === null && !building) {
      try {
        Deno.statSync(sqliteFile());
        update(() => {}, { convert: true });
      } catch { /* none */ }
    }
  }
  return built === null ? null : db;
}

/** {ready, built (ms), building: {phase, done, total} | null, error} */
export function status() {
  open();
  return { ready: !!built, built: built ?? null, building, error: failed };
}

/** Downloads the datasets and builds the database again; `onChange()` as it goes. */
export function update(onChange = () => {}, { convert = false } = {}) {
  if (building) return;
  building = { phase: convert ? "Converting" : "download", done: 0, total: 0 };
  failed = null;
  onChange();
  const worker = new Worker(new URL("./imdb-build.js", import.meta.url), { type: "module" });
  worker.onmessage = (e) => {
    const m = e.data;
    if (m.progress) return (building = m.progress), onChange();
    worker.terminate();
    building = null;
    if (m.error) failed = m.error;
    built = undefined; // (the new one's: asked again)
    onChange();
  };
  worker.onerror = (e) => {
    e.preventDefault();
    worker.terminate();
    building = null;
    failed = e.message;
    onChange();
  };
  worker.postMessage({ dir: imdbDir(), convert });
}

const TITLE = `SELECT t.id, t.type, t.title, t.year, t.end_year AS endYear, t.minutes, t.genres, r.rating, r.votes
  FROM titles t LEFT JOIN ratings r ON r.id = t.id`;

/** Titles called `name` (normalized; their own or original title), most voted first. */
export function lookup(name, { series = null } = {}) {
  const d = open();
  if (!d) return [];
  const types = series === null ? "" : series ? " AND t.type IN ('tvSeries', 'tvMiniSeries')" : " AND t.type NOT IN ('tvSeries', 'tvMiniSeries')";
  return d.prepare(`${TITLE} WHERE t.id IN (SELECT id FROM names WHERE norm = ?)${types} ORDER BY coalesce(r.votes, 0) DESC LIMIT 30`).all(norm(name));
}

/**
 * Titles with all of `words` (normalized) in their name, most voted first:
 * candidates for matching, and picking one by hand. The words are looked up
 * in names' words (a full-text index), the best few hundred by how well they match.
 */
export function withWords(words, limit = 30) {
  const d = open();
  words = words.map((w) => norm(w)).filter(Boolean);
  if (!d || !words.length) return [];
  const query = words.map((w) => (w.length > 2 ? `${w}:*` : w)).join(" & "); // ("fred" finds "freds")
  return d.prepare(`${TITLE} WHERE t.id IN (SELECT id FROM names WHERE words @@ to_tsquery('simple', ?)
    ORDER BY ts_rank(words, to_tsquery('simple', ?)) DESC LIMIT 400) ORDER BY coalesce(r.votes, 0) DESC LIMIT ?`).all(query, query, limit);
}

/** Titles found by what's typed (picking one by hand): its words, the last one a prefix. */
export function search(text, limit = 30) {
  const words = norm(text).split(" ").filter(Boolean);
  const d = open();
  if (!d || !words.length) return [];
  const query = words.map((w, i) => (i === words.length - 1 ? `${w}:*` : w)).join(" & ");
  return d.prepare(`${TITLE} WHERE t.id IN (SELECT id FROM names WHERE words @@ to_tsquery('simple', ?)
    ORDER BY ts_rank(words, to_tsquery('simple', ?)) DESC LIMIT 2000) ORDER BY coalesce(r.votes, 0) DESC LIMIT ?`).all(query, query, limit);
}

export function title(id) {
  return open()?.prepare(`${TITLE} WHERE t.id = ?`).get(id) ?? null;
}

/** A show's episodes: [{id, season, episode, title, year, rating, votes}], in order. */
export function episodes(seriesId) {
  const d = open();
  if (!d) return [];
  return d.prepare(`SELECT e.id, e.season, e.episode, n.title, n.year, r.rating, r.votes FROM episodes e
    LEFT JOIN episode_titles n ON n.id = e.id LEFT JOIN ratings r ON r.id = e.id
    WHERE e.parent = ? ORDER BY e.season, e.episode`).all(seriesId);
}

/** "tt0111161" for an id. */
export const tconst = (id) => `tt${String(id).padStart(7, "0")}`;
