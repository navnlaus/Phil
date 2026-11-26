// Brave's bookmarks and history, for the browser to take in (store.js import()): its
// Default profile's Bookmarks (JSON) and History (SQLite: read from a copy, Brave
// keeps the file locked while it runs). History: the last HISTORY_DAYS' pages.
import { join } from "@std/path";
import { DatabaseSync } from "node:sqlite";

const HISTORY_DAYS = 365;
const MAX_PAGES = 20_000;
// Chromium's times: microseconds since 1601; ours, milliseconds since 1970.
const fromChrome = (t) => Math.max(0, Math.round(Number(t) / 1000 - 11_644_473_600_000));

export function braveProfile() {
  const config = Deno.env.get("XDG_CONFIG_HOME") || join(Deno.env.get("HOME") ?? "/", ".config");
  return join(config, "BraveSoftware", "Brave-Browser", "Default");
}

/** {bookmarks, history} as store.import() takes them; null: no Brave here. */
export async function readBrave(profile = braveProfile()) {
  let bookmarks = [], history = [];
  try {
    const roots = JSON.parse(await Deno.readTextFile(join(profile, "Bookmarks"))).roots ?? {};
    const node = (n) => n.type === "folder" ? { folder: true, title: n.name ?? "", children: (n.children ?? []).map(node) } : { title: n.name ?? "", url: n.url };
    bookmarks = [
      roots.bookmark_bar && { bar: true, title: "Bookmarks bar", children: (roots.bookmark_bar.children ?? []).map(node) },
      roots.other && { title: roots.other.name || "Other bookmarks", children: (roots.other.children ?? []).map(node) },
      roots.synced && { title: roots.synced.name || "Mobile bookmarks", children: (roots.synced.children ?? []).map(node) },
    ].filter(Boolean);
  } catch (err) {
    if (!(err instanceof Deno.errors.NotFound)) throw err;
  }
  const copy = await Deno.makeTempFile({ prefix: "phil-brave-history-" });
  try {
    await Deno.copyFile(join(profile, "History"), copy);
    const db = new DatabaseSync(copy, { readOnly: true });
    const since = (Date.now() - HISTORY_DAYS * 86_400_000 + 11_644_473_600_000) * 1000;
    // (Chromium's times are past 2^53: read as BigInts.)
    const pagesQuery = db.prepare(`SELECT id, url, title, visit_count, typed_count, last_visit_time FROM urls
      WHERE hidden = 0 AND last_visit_time >= ? AND url LIKE 'http%' ORDER BY last_visit_time DESC LIMIT ?`);
    pagesQuery.setReadBigInts(true);
    const pages = pagesQuery.all(BigInt(since), MAX_PAGES);
    const times = db.prepare("SELECT visit_time FROM visits WHERE url = ? AND visit_time >= ? ORDER BY visit_time DESC LIMIT 20");
    times.setReadBigInts(true);
    history = pages.map((p) => ({
      url: p.url, title: p.title, visits: Number(p.visit_count) || 1, typed: Number(p.typed_count) || 0, last: fromChrome(p.last_visit_time),
      visitTimes: times.all(p.id, BigInt(since)).map((v) => fromChrome(v.visit_time)),
    }));
    db.close();
  } catch (err) {
    if (!(err instanceof Deno.errors.NotFound)) throw err;
  } finally {
    await Deno.remove(copy).catch(() => {});
  }
  return bookmarks.length || history.length ? { bookmarks, history } : null;
}
