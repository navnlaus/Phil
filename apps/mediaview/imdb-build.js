// A worker (imdb.js update()): downloads IMDb's datasets and builds the
// database from them, telling how far it is ({progress: {phase, done,
// total}}), then {ok} or {error}. Built beside the old one (PostgreSQL's schema imdb_building:
// its rows written as tab-separated files, then COPY'd in, the fastest way in) and swapped in
// (renamed imdb) at once. ({convert}: from the SQLite database it was in before, not
// downloaded: that file gone after.)
import { DatabaseSync } from "node:sqlite";
import { join } from "@std/path";
import { norm } from "./imdb.js";
import { openPostgres } from "../../engine/postgres.js";
import { pgServer } from "../../engine/pgserver.js";

const BASE = "https://datasets.imdbws.com/";
const FILES = ["title.ratings.tsv.gz", "title.episode.tsv.gz", "title.basics.tsv.gz"];
// What's kept of title.basics (episodes go to their own table; shorts, games and the like aren't).
const KINDS = new Set(["movie", "tvMovie", "tvSeries", "tvMiniSeries", "tvSpecial", "video"]);

self.onmessage = async ({ data: { dir, convert = false } }) => {
  try {
    await (convert ? fromSqlite(dir) : build(dir));
    self.postMessage({ ok: true });
  } catch (err) {
    self.postMessage({ error: err.message });
  }
};

const progress = (phase, done, total) => self.postMessage({ progress: { phase, done, total } });

async function build(dir) {
  await Deno.mkdir(dir, { recursive: true });
  // Downloaded again only when IMDb has newer ones (the dates of the last, in
  // downloaded.json; the files themselves go once they're read).
  const datesFile = join(dir, "downloaded.json");
  const dates = await Deno.readTextFile(datesFile).then(JSON.parse).catch(() => ({}));
  const fresh = {};
  for (const name of FILES) {
    const res = await fetch(BASE + name, { method: "HEAD" });
    if (!res.ok) throw new Error(`${name}: ${res.status} ${res.statusText}`);
    fresh[name] = res.headers.get("last-modified") ?? "";
  }
  const built = isBuilt();
  // (Newer, not just different: IMDb's servers don't all have the latest at once, and some answer with older ones.)
  const newer = (name) => !dates[name] || !fresh[name] || Date.parse(fresh[name]) > Date.parse(dates[name]);
  if (built && !FILES.some(newer)) return; // up to date
  for (const name of FILES) {
    const res = await fetch(BASE + name);
    if (!res.ok) throw new Error(`${name}: ${res.status} ${res.statusText}`);
    fresh[name] = res.headers.get("last-modified") ?? fresh[name]; // (what was downloaded: maybe not what was asked about)
    const total = Number(res.headers.get("content-length")) || 0;
    const file = join(dir, name), tmp = `${file}.part`;
    const out = await Deno.open(tmp, { write: true, create: true, truncate: true });
    let done = 0, last = 0;
    for await (const chunk of res.body) {
      await out.write(chunk);
      done += chunk.length;
      if (Date.now() - last > 300) (last = Date.now()), progress(`Downloading ${name}`, done, total);
    }
    out.close();
    await Deno.rename(tmp, file);
  }

  const out = tables(dir);
  const id = (t) => Number(t.slice(2));
  const int = (v) => (v === "\\N" ? null : Number(v));
  await rows(join(dir, "title.ratings.tsv.gz"), "Reading ratings", (c) => out.ratings.add(id(c[0]), Number(c[1]), Number(c[2])));
  await rows(join(dir, "title.episode.tsv.gz"), "Reading episodes", (c) => out.episodes.add(id(c[0]), id(c[1]), int(c[2]), int(c[3])));
  // tconst titleType primaryTitle originalTitle isAdult startYear endYear runtimeMinutes genres
  await rows(join(dir, "title.basics.tsv.gz"), "Reading titles", (c) => {
    if (c[1] === "tvEpisode") return void out.episode_titles.add(id(c[0]), c[2], int(c[5]));
    if (!KINDS.has(c[1]) || c[4] === "1") return;
    const n = id(c[0]);
    out.titles.add(n, c[1], c[2], int(c[5]), int(c[6]), int(c[7]), c[8] === "\\N" ? "" : c[8]);
    const a = norm(c[2]), b = norm(c[3]);
    out.names.add(a, n);
    if (b && b !== a) out.names.add(b, n);
  });
  await load(out);
  await Deno.writeTextFile(datesFile, JSON.stringify(fresh));
  for (const name of FILES) await Deno.remove(join(dir, name)).catch(() => {});
}

// ---------------------------------------------------------------- PostgreSQL

const SCHEMA = `
  CREATE TABLE titles (id INTEGER PRIMARY KEY, type TEXT, title TEXT, year INTEGER, end_year INTEGER, minutes INTEGER, genres TEXT);
  CREATE TABLE names (norm TEXT, id INTEGER, words tsvector GENERATED ALWAYS AS (to_tsvector('simple', norm)) STORED);
  CREATE TABLE ratings (id INTEGER PRIMARY KEY, rating REAL, votes INTEGER);
  CREATE TABLE episodes (id INTEGER PRIMARY KEY, parent INTEGER, season INTEGER, episode INTEGER);
  CREATE TABLE episode_titles (id INTEGER PRIMARY KEY, title TEXT, year INTEGER);
  CREATE TABLE meta (built BIGINT NOT NULL);`;
const COLUMNS = { titles: null, names: ["norm", "id"], ratings: null, episodes: null, episode_titles: null };

/** Whether it's built (imdb's tables there). */
function isBuilt() {
  const db = openPostgres({ socket: pgServer(), database: "phil" });
  try {
    return !!db.get("SELECT 1 AS x FROM information_schema.tables WHERE table_schema = 'imdb' AND table_name = 'meta'");
  } finally {
    db.close();
  }
}

// A file per table, rows added as COPY's text format has them (\\N null; \\, tab, newline escaped).
function tables(dir) {
  const out = {};
  for (const name of Object.keys(COLUMNS)) {
    const path = join(dir, `${name}.copy`);
    const file = Deno.openSync(path, { write: true, create: true, truncate: true });
    const enc = new TextEncoder();
    let buf = "";
    const field = (v) => (v === null || v === undefined ? "\\N" : String(v).replace(/[\\\t\n\r]/g, (c) => ({ "\\": "\\\\", "\t": "\\t", "\n": "\\n", "\r": "\\r" })[c]));
    out[name] = {
      path,
      add(...cols) {
        buf += cols.map(field).join("\t") + "\n";
        if (buf.length > 1 << 20) file.writeSync(enc.encode(buf)), (buf = "");
      },
      close() {
        if (buf) file.writeSync(enc.encode(buf));
        file.close();
      },
    };
  }
  return out;
}

// The files COPY'd into imdb_building, indexed, then it made imdb (the old one gone) at once.
async function load(out) {
  for (const t of Object.values(out)) t.close();
  const db = openPostgres({ socket: pgServer(), database: "phil" });
  try {
    db.exec("DROP SCHEMA IF EXISTS imdb_building CASCADE; CREATE SCHEMA imdb_building; SET search_path TO imdb_building, public;" + SCHEMA);
    for (const [name, t] of Object.entries(out)) {
      progress(`Loading ${name.replace("_", " ")}`, 0, 0);
      db.copyFrom(name, t.path, COLUMNS[name]);
    }
    progress("Indexing", 0, 0);
    db.exec(`CREATE INDEX names_norm ON names (norm); CREATE INDEX names_id ON names (id); CREATE INDEX names_words ON names USING gin (words);
      CREATE INDEX episodes_parent ON episodes (parent); INSERT INTO meta VALUES (${Date.now()}); ANALYZE;`);
    db.exec("BEGIN; DROP SCHEMA IF EXISTS imdb CASCADE; ALTER SCHEMA imdb_building RENAME TO imdb; COMMIT;");
  } finally {
    db.close();
    for (const t of Object.values(out)) await Deno.remove(t.path).catch(() => {});
  }
}

// The SQLite database it was in before (imdb.sqlite), its tables as they are: in, then gone.
async function fromSqlite(dir) {
  const file = join(dir, "imdb.sqlite");
  const old = new DatabaseSync(file, { readOnly: true });
  const out = tables(dir);
  try {
    for (const name of Object.keys(COLUMNS)) {
      const total = Number(old.prepare(`SELECT count(*) AS n FROM ${name}`).get().n);
      let done = 0;
      const cols = COLUMNS[name] ?? null;
      for (const r of old.prepare(`SELECT ${cols ? cols.join(", ") : "*"} FROM ${name}`).iterate()) {
        out[name].add(...Object.values(r));
        if (++done % 200_000 === 0) progress(`Converting ${name.replace("_", " ")}`, done, total);
      }
    }
  } finally {
    old.close();
  }
  await load(out);
  for (const end of ["", "-wal", "-shm"]) await Deno.remove(`${file}${end}`).catch(() => {});
}

// Each line of a gzipped TSV file but the header, split into columns.
async function rows(file, phase, each) {
  const size = (await Deno.stat(file)).size;
  let read = 0, last = 0, buf = "", header = true;
  const f = await Deno.open(file);
  const counted = f.readable.pipeThrough(new TransformStream({
    transform(chunk, ctl) {
      read += chunk.length;
      ctl.enqueue(chunk);
    },
  }));
  for await (const text of counted.pipeThrough(new DecompressionStream("gzip")).pipeThrough(new TextDecoderStream())) {
    buf += text;
    const lines = buf.split("\n");
    buf = lines.pop();
    for (const line of lines) {
      if (header) {
        header = false;
        continue;
      }
      if (line) each(line.split("\t"));
    }
    if (Date.now() - last > 300) (last = Date.now()), progress(phase, read, size);
  }
  if (buf) each(buf.split("\t"));
}
