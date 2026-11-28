// The browser's own data, in PostgreSQL (phil's own server, engine/pgserver.js: the "browser"
// schema of its "phil" database; engine/postgres.js): where you've been (visits, and each
// page's title and how often), bookmarks (in folders: the bookmarks bar's, the others'), each
// site's zoom, the downloads, the settings, the playlist (YouTube videos middle-clicked, by day,
// each watched or not), the passwords (sealed), and the sessions (each window's tabs, to open
// again). Every engine's at once: no locks. A private window's, an incognito engine's: a schema
// of its own on the private server (in memory: tmpfs), dropped as it closes.
// (From DuckDB (browser.duckdb, before): taken in the first time, the file kept, renamed.)
import { join } from "@std/path";
import { ident, openPostgres } from "../../engine/postgres.js";
import { pgServer } from "../../engine/pgserver.js";

const BAR = 1, OTHER = 2; // the two folders every bookmark is under

// (DuckDB's, for taking in the data it had, once: loaded only then.)
let DUCKDB = null;
try {
  const exists = Deno.statSync(storePath());
  if (exists) DUCKDB = await import("../../engine/duckdb.js");
} catch { /* none: never needed */ }

export const SEARCH_ENGINES = {
  duckduckgo: { name: "DuckDuckGo", url: "https://duckduckgo.com/?q=%s" },
  brave: { name: "Brave Search", url: "https://search.brave.com/search?q=%s" },
  google: { name: "Google", url: "https://www.google.com/search?q=%s" },
  startpage: { name: "Startpage", url: "https://www.startpage.com/do/search?q=%s" },
  kagi: { name: "Kagi", url: "https://kagi.com/search?q=%s" },
};

const DEFAULTS = { search: "duckduckgo", home: "", blockAds: true, bookmarksBar: "always", suggest: true, imported: false, pinnedPages: ["playlist", "downloads"], userscriptsOff: [], userscriptsSeeded: {}, youtubeList: null, youtubeOrdered: false, aiModel: "", aiContext: "" }; // (bookmarksBar: always, newtab, never; pinnedPages: the browser's pages whose buttons are always in the toolbar; userscriptsOff: the scripts switched off, by file; userscriptsSeeded: phil's put in the folder, name -> its fingerprint, userscripts.js)

/** Where it was: $XDG_DATA_HOME/phil/browser.duckdb (DuckDB's, before PostgreSQL). */
export function storePath() {
  const data = Deno.env.get("XDG_DATA_HOME") || join(Deno.env.get("HOME") ?? "/", ".local/share");
  return join(data, "phil", "browser.duckdb");
}

export class BrowserStore {
  // (`memory`: a private window's, an incognito engine's: the private server's, a schema of its own.)
  constructor({ memory = false } = {}) {
    this.memory = memory;
    // (A private one's named by its engine (pid): those of engines gone, never closed, dropped.)
    this.schema = memory ? `private_${Deno.pid}_${crypto.randomUUID().slice(0, 8)}` : "browser";
    if (memory) {
      const db = openPostgres({ socket: pgServer("private"), database: "phil" });
      for (const { name } of db.all("SELECT nspname AS name FROM pg_namespace WHERE nspname LIKE 'private\\_%'")) {
        const pid = Number(/^private_(\d+)_/.exec(name)?.[1]);
        let alive = false;
        try {
          // (ps, not /proc: the compiled engine may not read /proc.)
          alive = pid > 0 && new Deno.Command("ps", { args: ["-p", String(pid)], stdout: "null", stderr: "null" }).outputSync().success;
        } catch { /* no ps: kept */ alive = true; }
        if (!alive) db.exec(`DROP SCHEMA IF EXISTS ${ident(name)} CASCADE`);
      }
      db.close();
    }
    this.db = openPostgres({ socket: pgServer(memory ? "private" : "own"), database: "phil", schema: this.schema });
    this.db.exec(`
      CREATE EXTENSION IF NOT EXISTS pg_trgm SCHEMA public;
      CREATE SEQUENCE IF NOT EXISTS ids START 10;
      CREATE TABLE IF NOT EXISTS pages (url VARCHAR NOT NULL, title VARCHAR, visits INTEGER NOT NULL DEFAULT 0, typed INTEGER NOT NULL DEFAULT 0, last BIGINT NOT NULL DEFAULT 0);
      CREATE UNIQUE INDEX IF NOT EXISTS pages_url ON pages (md5(url));
      CREATE TABLE IF NOT EXISTS visits (url VARCHAR NOT NULL, title VARCHAR, visited BIGINT NOT NULL);
      CREATE INDEX IF NOT EXISTS visits_visited ON visits (visited DESC);
      CREATE INDEX IF NOT EXISTS visits_url ON visits (md5(url));
      CREATE INDEX IF NOT EXISTS visits_search ON visits USING gin (url gin_trgm_ops, title gin_trgm_ops);
      CREATE INDEX IF NOT EXISTS pages_search ON pages USING gin (url gin_trgm_ops, title gin_trgm_ops);
      CREATE TABLE IF NOT EXISTS bookmarks (id INTEGER PRIMARY KEY DEFAULT nextval('ids'), parent INTEGER, folder BOOLEAN NOT NULL DEFAULT false, title VARCHAR, url VARCHAR, position DOUBLE PRECISION NOT NULL DEFAULT 0, added BIGINT NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS zoom (host VARCHAR PRIMARY KEY, level DOUBLE PRECISION NOT NULL);
      CREATE TABLE IF NOT EXISTS downloads (id VARCHAR PRIMARY KEY, url VARCHAR, name VARCHAR, path VARCHAR, total BIGINT, received BIGINT, state VARCHAR, started BIGINT, ended BIGINT);
      CREATE TABLE IF NOT EXISTS settings (key VARCHAR PRIMARY KEY, value VARCHAR);
      CREATE TABLE IF NOT EXISTS playlist (day VARCHAR NOT NULL, video VARCHAR NOT NULL, url VARCHAR NOT NULL, added BIGINT NOT NULL, title VARCHAR, channel VARCHAR, channel_url VARCHAR, duration INTEGER, views BIGINT, published VARCHAR, PRIMARY KEY (day, video));
      ALTER TABLE playlist ADD COLUMN IF NOT EXISTS watched BIGINT;
      ALTER TABLE playlist ADD COLUMN IF NOT EXISTS position DOUBLE PRECISION;
      ALTER TABLE playlist ADD COLUMN IF NOT EXISTS youtube BOOLEAN DEFAULT false;
      CREATE TABLE IF NOT EXISTS youtube_remove (video VARCHAR PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS passwords (origin VARCHAR NOT NULL, username VARCHAR NOT NULL, password VARCHAR NOT NULL, created BIGINT NOT NULL, used BIGINT, PRIMARY KEY (origin, username));
      CREATE TABLE IF NOT EXISTS permissions (origin VARCHAR PRIMARY KEY, notifications BOOLEAN);
      CREATE TABLE IF NOT EXISTS unblocked (host VARCHAR PRIMARY KEY, since BIGINT NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions (win VARCHAR PRIMARY KEY, tabs VARCHAR NOT NULL, here INTEGER NOT NULL DEFAULT 0, updated BIGINT NOT NULL);
      ALTER TABLE sessions ADD COLUMN IF NOT EXISTS ai VARCHAR;
    `);
    if (!this.db.get("SELECT 1 AS x FROM bookmarks WHERE id = 1")) {
      this.db.run("INSERT INTO bookmarks (id, parent, folder, title, position) VALUES (1, NULL, true, 'Bookmarks bar', 0), (2, NULL, true, 'Other bookmarks', 1)");
    }
  }

  /** Its data as DuckDB had it (browser.duckdb), taken in, every table as it was (what's here
   *  already kept); the file kept, renamed (….migrated): not read again. Done: true; nothing to
   *  do: true; the file another engine's still (an older one, running): false, tried again later. */
  fromDuckDB() {
    const file = storePath();
    try {
      Deno.statSync(file);
    } catch {
      return true;
    }
    const { openDuckDB } = DUCKDB ?? {};
    if (!openDuckDB) return true;
    let old;
    try {
      old = openDuckDB(file);
    } catch (err) {
      console.error(`browser: DuckDB's data not taken in yet (${err.message.split("\n")[0]}): again in a while`);
      return false;
    }
    try {
      const plain = (v) => (typeof v === "bigint" ? Number(v) : v);
      this.db.transaction(() => {
        for (const table of ["pages", "visits", "bookmarks", "zoom", "downloads", "settings", "playlist", "youtube_remove", "passwords", "permissions", "unblocked", "sessions"]) {
          let rows;
          try {
            rows = old.all(`SELECT * FROM ${table}`);
          } catch {
            continue; // (not there yet, in that one)
          }
          if (!rows.length) continue;
          const json = JSON.stringify(rows, (_, v) => plain(v));
          this.db.run(`INSERT INTO ${table} SELECT * FROM json_populate_recordset(NULL::${table}, ?::json) ON CONFLICT DO NOTHING`, json);
        }
        this.db.exec("SELECT setval('ids', greatest(10, (SELECT coalesce(max(id), 0) + 1 FROM bookmarks)))");
      });
      console.error(`browser: its data taken in from DuckDB (${file}: kept, as ${file}.migrated)`);
    } finally {
      old.close();
    }
    Deno.renameSync(file, `${file}.migrated`);
    try {
      Deno.renameSync(`${file}.wal`, `${file}.migrated.wal`);
    } catch { /* none */ }
    return true;
  }

  // ---------------------------------------------------------------- settings

  settings() {
    const s = { ...DEFAULTS };
    for (const { key, value } of this.db.all("SELECT key, value FROM settings")) {
      try {
        s[key] = JSON.parse(value);
      } catch { /* left as it was */ }
    }
    return s;
  }

  setSettings(changes) {
    for (const [key, value] of Object.entries(changes)) {
      if (!(key in DEFAULTS)) continue;
      this.db.run("INSERT INTO settings VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", key, JSON.stringify(value));
    }
    return this.settings();
  }

  // ---------------------------------------------------------------- history

  /** A page visited (`typed`: its address typed, not followed to). */
  visit(url, title, { typed = false } = {}) {
    if (!/^(https?|file|ftp):/i.test(url)) return;
    const now = Date.now();
    this.db.transaction(() => {
      // (The same page again within a minute, a reload: not another visit.)
      const last = this.db.get("SELECT visited FROM visits WHERE url = ? ORDER BY visited DESC LIMIT 1", url);
      if (!last || now - last.visited > 60_000) this.db.run("INSERT INTO visits VALUES (?, ?, ?)", url, title || null, now);
      this.db.run(`INSERT INTO pages VALUES (?, ?, 1, ?, ?) ON CONFLICT ((md5(url))) DO UPDATE SET
        title = coalesce(excluded.title, pages.title), visits = pages.visits + 1, typed = pages.typed + excluded.typed, last = excluded.last`, url, title || null, typed ? 1 : 0, now);
    });
  }

  /** A page's title, once it has one (it comes after its address). */
  title(url, title) {
    if (!title) return;
    this.db.run("UPDATE pages SET title = ? WHERE url = ?", title, url);
    this.db.run("UPDATE visits SET title = ? WHERE url = ? AND visited = (SELECT max(visited) FROM visits WHERE url = ?)", title, url, url);
  }

  /** Visits, the newest first: `q` in their address or title; before `before` (ms). */
  history({ q = "", before = null, limit = 200 } = {}) {
    const like = `%${q}%`;
    // (Each table's search index used: its pages' addresses and titles, the visits' own titles.)
    const found = q ? "AND (md5(v.url) IN (SELECT md5(url) FROM pages WHERE url ILIKE ? OR title ILIKE ?) OR v.title ILIKE ?)" : "";
    return this.db.all(`SELECT v.url, coalesce(v.title, p.title) AS title, v.visited AS "at" FROM visits v LEFT JOIN pages p ON md5(p.url) = md5(v.url)
      WHERE (?::bigint IS NULL OR v.visited < ?) ${found}
      ORDER BY v.visited DESC LIMIT ?`, before, before, ...(q ? [like, like, like] : []), limit);
  }

  forget({ url = null, since = null } = {}) {
    if (url) {
      this.db.run("DELETE FROM visits WHERE url = ?", url);
      this.db.run("DELETE FROM pages WHERE url = ?", url);
    } else if (since !== null) {
      this.db.run("DELETE FROM visits WHERE visited >= ?", since);
      this.db.run("DELETE FROM pages WHERE url NOT IN (SELECT DISTINCT url FROM visits)");
    }
  }

  /** Pages for the address bar's suggestions: `q`'s words in their address or title, the most visited (and typed) first. */
  matches(q, limit = 6) {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 6);
    if (!words.length) return [];
    const where = words.map(() => "(url ILIKE ? OR title ILIKE ?)").join(" AND "); // (no coalesce: its search index used)
    const params = words.flatMap((w) => [`%${w}%`, `%${w}%`]);
    // A page whose host starts with what's typed first; then by visits (typed ones weigh more), recent ones up.
    const rows = this.db.all(`SELECT url, title, visits, typed, last FROM pages WHERE ${where} ORDER BY visits + typed * 4 DESC, last DESC LIMIT 60`, ...params);
    const host = (u) => u.replace(/^[a-z]+:\/\/(www\.)?/i, "");
    const score = (r) => (host(r.url).toLowerCase().startsWith(words[0]) ? 1000 : 0) + r.visits + r.typed * 4 + Math.max(0, 30 - (Date.now() - r.last) / 86_400_000);
    return rows.sort((a, b) => score(b) - score(a)).slice(0, limit).map(({ url, title }) => ({ url, title }));
  }

  /** The most visited pages (a new tab's). */
  topSites(limit = 12) {
    return this.db.all("SELECT url, title FROM pages WHERE visits > 1 OR typed > 0 ORDER BY visits + typed * 4 DESC, last DESC LIMIT ?", limit);
  }

  // ---------------------------------------------------------------- bookmarks

  /** Every bookmark and folder: [{id, parent, folder, title, url, position}]. */
  bookmarks() {
    return this.db.all("SELECT id, parent, folder, title, url, position FROM bookmarks ORDER BY parent NULLS FIRST, position, id");
  }

  bookmarked(url) {
    return this.db.get("SELECT id, parent, title FROM bookmarks WHERE url = ? AND NOT folder LIMIT 1", url) ?? null;
  }

  addBookmark({ parent = BAR, title = "", url = null, folder = false }) {
    if (!folder && !url) throw new Error("a bookmark needs an address");
    const pos = this.db.get("SELECT coalesce(max(position), 0) + 1 AS p FROM bookmarks WHERE parent = ?", parent).p;
    return this.db.get("INSERT INTO bookmarks (parent, folder, title, url, position, added) VALUES (?, ?, ?, ?, ?, ?) RETURNING id", parent, folder, title, folder ? null : url, pos, Date.now()).id;
  }

  /** Changed: its title, address, folder, or place (before bookmark `before` in its folder; at the end if none). */
  updateBookmark(id, { title, url, parent, before }) {
    if (id === BAR || id === OTHER) throw new Error("the bookmarks bar and Other bookmarks stay");
    const b = this.db.get("SELECT * FROM bookmarks WHERE id = ?", id);
    if (!b) throw new Error("no such bookmark");
    if (title !== undefined) this.db.run("UPDATE bookmarks SET title = ? WHERE id = ?", title, id);
    if (url !== undefined && !b.folder) this.db.run("UPDATE bookmarks SET url = ? WHERE id = ?", url, id);
    if (parent !== undefined || before !== undefined) {
      const to = parent ?? b.parent;
      if (b.folder && this.#within(to, id)) throw new Error("a folder can't go inside itself");
      let pos;
      const next = before != null ? this.db.get("SELECT position FROM bookmarks WHERE id = ? AND parent = ?", before, to) : null;
      if (next) {
        const prev = this.db.get("SELECT max(position) AS p FROM bookmarks WHERE parent = ? AND position < ? AND id <> ?", to, next.position, id);
        pos = prev?.p != null ? (prev.p + next.position) / 2 : next.position - 1;
      } else pos = this.db.get("SELECT coalesce(max(position), 0) + 1 AS p FROM bookmarks WHERE parent = ? AND id <> ?", to, id).p;
      this.db.run("UPDATE bookmarks SET parent = ?, position = ? WHERE id = ?", to, pos, id);
    }
  }

  removeBookmark(id) {
    if (id === BAR || id === OTHER) throw new Error("the bookmarks bar and Other bookmarks stay");
    const ids = [id];
    for (let i = 0; i < ids.length; i++) ids.push(...this.db.all("SELECT id FROM bookmarks WHERE parent = ?", ids[i]).map((r) => r.id));
    for (const x of ids) this.db.run("DELETE FROM bookmarks WHERE id = ?", x);
  }

  // Whether folder `id` is `ancestor` or inside it.
  #within(id, ancestor) {
    for (let at = id; at != null; at = this.db.get("SELECT parent FROM bookmarks WHERE id = ?", at)?.parent) {
      if (at === ancestor) return true;
    }
    return false;
  }

  // ---------------------------------------------------------------- zoom, downloads

  zoomLevels() {
    return Object.fromEntries(this.db.all("SELECT host, level FROM zoom").map((r) => [r.host, r.level]));
  }

  setZoom(host, level) {
    if (!host) return;
    if (Math.abs(level) < 0.01) this.db.run("DELETE FROM zoom WHERE host = ?", host);
    else this.db.run("INSERT INTO zoom VALUES (?, ?) ON CONFLICT (host) DO UPDATE SET level = excluded.level", host, level);
  }

  download(d) {
    const ended = ["complete", "canceled", "interrupted"].includes(d.state) ? Date.now() : null;
    this.db.run(`INSERT INTO downloads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET
      name = excluded.name, path = excluded.path, total = excluded.total, received = excluded.received, state = excluded.state, ended = coalesce(excluded.ended, downloads.ended)`,
      d.id, d.url ?? "", d.name ?? "", d.path ?? "", d.total ?? 0, d.received ?? 0, d.state ?? "", d.started ?? Date.now(), ended);
  }

  downloads(limit = 200) {
    return this.db.all("SELECT * FROM downloads ORDER BY started DESC LIMIT ?", limit);
  }

  // ---------------------------------------------------------------- the playlist

  /** A YouTube video (its id, `video`) added to `day`'s ("2026-11-26": the day it's added, local),
   * or moved to its top if it's there; what's known of it kept. */
  addToPlaylist({ day, video, url, title = null, channel = null }) {
    this.db.run(`INSERT INTO playlist (day, video, url, added, title, channel) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (day, video) DO UPDATE SET added = excluded.added, title = coalesce(excluded.title, playlist.title), channel = coalesce(excluded.channel, playlist.channel)`,
      day, video, url, Date.now(), title, channel);
  }

  /** What's been found out about `video` (its title, channel, length in s, views, published "YYYYMMDD"), every day it's on. */
  setPlaylistInfo(video, { title, channel, channel_url, duration, views, published }) {
    this.db.run(`UPDATE playlist SET title = coalesce(?, title), channel = coalesce(?, channel), channel_url = coalesce(?, channel_url),
      duration = coalesce(?, duration), views = coalesce(?, views), published = coalesce(?, published) WHERE video = ?`,
      title ?? null, channel ?? null, channel_url ?? null, duration ?? null, views ?? null, published ?? null, video);
  }

  /** The days with videos, newest first: [{day, count}]. */
  playlistDays() {
    return this.db.all("SELECT day, count(*)::INTEGER AS count FROM playlist GROUP BY day ORDER BY day DESC");
  }

  /** `day`'s videos, the last added first. */
  playlist(day) {
    return this.db.all("SELECT * FROM playlist WHERE day = ? ORDER BY added DESC", day);
  }

  /** `video` watched (its page visited), wherever it's in the playlist. */
  watched(video) {
    this.db.run("UPDATE playlist SET watched = ? WHERE video = ? AND watched IS NULL", Date.now(), video);
  }

  /** `video` marked watched (`on`) or not, wherever it's in the playlist. */
  setWatched(video, on) {
    this.db.run("UPDATE playlist SET watched = ? WHERE video = ?", on ? Date.now() : null, video);
  }

  /** The sites' notifications allowed (true) or blocked (false): {origin: bool}. */
  notificationDecisions() {
    return Object.fromEntries(this.db.all("SELECT origin, notifications FROM permissions WHERE notifications IS NOT NULL ORDER BY origin").map((r) => [r.origin, !!r.notifications]));
  }

  /** `origin`'s notifications allowed, blocked, or (null) asked about again. */
  setNotifications(origin, allowed) {
    if (allowed === null) this.db.run("DELETE FROM permissions WHERE origin = ?", origin);
    else this.db.run("INSERT INTO permissions VALUES (?, ?) ON CONFLICT (origin) DO UPDATE SET notifications = excluded.notifications", origin, allowed);
  }

  /** The sites left as they are (the shield turned off): nothing blocked or put in their pages. */
  unblockedSites() {
    return this.db.all("SELECT host FROM unblocked ORDER BY host").map((r) => r.host);
  }

  /** `host` left as it is (true), or ads blocked there again (false). */
  setUnblocked(host, on) {
    if (on) this.db.run("INSERT INTO unblocked VALUES (?, ?) ON CONFLICT (host) DO NOTHING", host, Date.now());
    else this.db.run("DELETE FROM unblocked WHERE host = ?", host);
  }

  /** Where `video` was left (s; 0 or null: from its start), wherever it's in the playlist. */
  setPosition(video, at) {
    this.db.run("UPDATE playlist SET position = ? WHERE video = ?", at > 0 ? at : null, video);
  }

  /** The latest videos added not watched yet (each once, however many days it's on). */
  unwatched(limit = 3) {
    return this.db.all(`SELECT * FROM (SELECT *, row_number() OVER (PARTITION BY video ORDER BY added DESC) AS n FROM playlist WHERE watched IS NULL)
      WHERE n = 1 ORDER BY added DESC LIMIT ?`, limit);
  }

  removeFromPlaylist(day, video) {
    const onYouTube = this.db.all("SELECT 1 FROM playlist WHERE video = ? AND youtube LIMIT 1", video).length > 0;
    this.db.run("DELETE FROM playlist WHERE day = ? AND video = ?", day, video);
    // (Gone from every day: from YouTube's playlist too, next time it's synced.)
    if (onYouTube && !this.db.all("SELECT 1 FROM playlist WHERE video = ? LIMIT 1", video).length) {
      this.db.run("INSERT INTO youtube_remove VALUES (?) ON CONFLICT DO NOTHING", video);
    }
  }

  // The playlist on YouTube (a playlist of yours there, "Watch": youtube.js): what's to be done
  // there, each video once, the first added first (YouTube's in the order they're added).
  youtubePending() {
    const add = this.db.all(`SELECT video, min(added) AS added FROM playlist GROUP BY video
      HAVING NOT bool_or(coalesce(youtube, false)) ORDER BY min(added)`).map((r) => r.video);
    const remove = this.db.all("SELECT video FROM youtube_remove").map((r) => r.video);
    return { add, remove };
  }
  /** Its videos, each once, the newest added first (YouTube's playlist in this order). */
  youtubeOrder() {
    return this.db.all("SELECT video FROM playlist GROUP BY video ORDER BY max(added) DESC").map((r) => r.video);
  }
  /** `video` added to YouTube's playlist (`on`), or (false) not there: all again (another list). */
  setOnYouTube(video, on) {
    this.db.run("UPDATE playlist SET youtube = ? WHERE video = ?", on, video);
  }
  /** All to be added to YouTube's playlist again (it's a new one); none to take away. */
  forgetYouTube() {
    this.db.run("UPDATE playlist SET youtube = false");
    this.db.run("DELETE FROM youtube_remove");
  }
  /** `video` taken off YouTube's playlist. */
  removedFromYouTube(video) {
    this.db.run("DELETE FROM youtube_remove WHERE video = ?", video);
  }
  /** The playlist's videos whose title or channel has `q` (each once: its latest day), the latest first. */
  searchPlaylist(q, limit = 200) {
    const like = `%${String(q).replace(/[\\%_]/g, (c) => "\\" + c)}%`;
    return this.db.all(`SELECT * FROM (SELECT *, row_number() OVER (PARTITION BY video ORDER BY day DESC) AS n FROM playlist
      WHERE title ILIKE ? ESCAPE '\\' OR channel ILIKE ? ESCAPE '\\') WHERE n = 1 ORDER BY added DESC LIMIT ?`, like, like, limit);
  }

  // ---------------------------------------------------------------- passwords

  // Saved logins (passwords.js: the password sealed, encrypted with the keyring's key).
  /** A login kept (its password sealed), or the one there for that username replaced. */
  savePassword(origin, username, sealed) {
    this.db.run(`INSERT INTO passwords VALUES (?, ?, ?, ?, NULL) ON CONFLICT (origin, username) DO UPDATE SET password = excluded.password`, origin, username, sealed, Date.now());
  }
  /** `origin`'s logins' usernames, the last used first. */
  passwordsFor(origin) {
    return this.db.all("SELECT username FROM passwords WHERE origin = ? ORDER BY coalesce(used, created) DESC", origin).map((r) => r.username);
  }
  /** A login's sealed password (null: none), marked used. */
  sealedPassword(origin, username) {
    const r = this.db.all("SELECT password FROM passwords WHERE origin = ? AND username = ?", origin, username)[0];
    if (r) this.db.run("UPDATE passwords SET used = ? WHERE origin = ? AND username = ?", Date.now(), origin, username);
    return r?.password ?? null;
  }
  /** Every login (no passwords): [{origin, username, created, used}], by site. */
  allPasswords() {
    return this.db.all("SELECT origin, username, created, used FROM passwords ORDER BY origin, username");
  }
  deletePassword(origin, username) {
    this.db.run("DELETE FROM passwords WHERE origin = ? AND username = ?", origin, username);
  }

  // ---------------------------------------------------------------- sessions

  /** A window's tabs ([{url, title}]) and which it's on, kept to be opened again. */
  // (`ai`: its AI page's, {model, context, open}, or null.)
  saveSession(window, tabs, here, ai = null) {
    this.db.run("INSERT INTO sessions (win, tabs, here, updated, ai) VALUES (?, ?, ?, ?, ?) ON CONFLICT (win) DO UPDATE SET tabs = excluded.tabs, here = excluded.here, updated = excluded.updated, ai = excluded.ai",
      window, JSON.stringify(tabs), here, Date.now(), ai ? JSON.stringify(ai) : null);
  }

  /** The windows kept, the last changed first: [{window, tabs, here}]. */
  sessions() {
    return this.db.all("SELECT * FROM sessions ORDER BY updated DESC").map((s) => ({ window: s.win, tabs: JSON.parse(s.tabs), here: s.here, ai: s.ai ? JSON.parse(s.ai) : null })); // ("win": "window" was DuckDB's word)
  }

  /** The sessions of windows not in `windows` forgotten (left from before: a crash's). */
  forgetSessionsBut(windows) {
    for (const s of this.sessions()) if (!windows.includes(s.window)) this.forgetSession(s.window);
  }

  forgetSession(window) {
    this.db.run("DELETE FROM sessions WHERE win = ?", window);
  }

  clearDownloads() {
    this.db.run("DELETE FROM downloads WHERE state <> 'progress' AND state <> 'started' AND state <> 'paused'");
  }

  // ---------------------------------------------------------------- import

  /** Bookmarks and history from another browser ({bookmarks: [{folder, title, url, children}], history: [{url, title, visits, typed, last, visitTimes}]}). */
  import({ bookmarks = [], history = [] }, from) {
    let added = 0, pages = 0;
    this.db.transaction(() => {
      const known = new Set(this.db.all("SELECT url FROM bookmarks WHERE url IS NOT NULL").map((r) => r.url));
      const put = (nodes, parent) => {
        for (const n of nodes) {
          if (n.folder) {
            const id = this.addBookmark({ parent, title: n.title, folder: true });
            put(n.children ?? [], id);
          } else if (n.url && !known.has(n.url)) {
            this.addBookmark({ parent, title: n.title, url: n.url });
            known.add(n.url);
            added++;
          }
        }
      };
      for (const root of bookmarks) {
        // The other browser's bar onto this one's; its others in a folder named after it.
        if (root.bar) put(root.children ?? [], BAR);
        else if (root.children?.length) put(root.children, this.addBookmark({ parent: OTHER, title: `${from}: ${root.title}`, folder: true }));
      }
      // The pages in one go: from JSON of them (a file, as it was for DuckDB).
      if (history.length) {
        const file = Deno.makeTempFileSync({ prefix: "phil-browser-import-", suffix: ".json" });
        try {
          const seen = new Set();
          const rows = history.filter((p) => p.url && !seen.has(p.url) && seen.add(p.url)).map((p) => ({ url: p.url, title: p.title || null, visits: p.visits ?? 1, typed: p.typed ?? 0, last: p.last ?? 0, times: p.visitTimes ?? [] }));
          Deno.writeTextFileSync(file, JSON.stringify(rows));
          const json = Deno.readTextFileSync(file);
          const source = "json_to_recordset(?::json) AS x(url text, title text, visits integer, typed integer, last bigint, times bigint[])";
          this.db.run(`INSERT INTO pages SELECT url, title, visits, typed, last FROM ${source} ON CONFLICT ((md5(url))) DO UPDATE SET
            title = coalesce(pages.title, excluded.title), visits = pages.visits + excluded.visits, typed = pages.typed + excluded.typed, last = greatest(pages.last, excluded.last)`, json);
          this.db.run(`INSERT INTO visits SELECT url, title, unnest(times) FROM ${source}`, json);
          pages = rows.length;
        } finally {
          Deno.removeSync(file);
        }
      }
    });
    return { bookmarks: added, pages };
  }

  /** (DuckDB's log put in its file, once: PostgreSQL's server keeps its own.) */
  checkpoint() {}

  /** Done with: a private one's schema dropped (all of it gone). */
  close() {
    if (this.memory) {
      try {
        this.db.exec(`DROP SCHEMA IF EXISTS ${ident(this.schema)} CASCADE`);
      } catch { /* the server's gone: so is it */ }
    }
    this.db.close();
  }
}
