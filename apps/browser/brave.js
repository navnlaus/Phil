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

/**
 * Brave's cookies for `site` (a domain, "4chan.org": its own and its subdomains'), decrypted, as
 * DevTools' Network.setCookies takes them. Chromium's on Linux: "v11" encrypted with a key from
 * the keyring (Brave Safe Storage: secret-tool), "v10" with its built-in one ("peanuts"): AES-128-
 * CBC, the key PBKDF2-SHA1 of it ("saltysalt", one round); from its database version 24 each
 * value after a hash of its domain (32 bytes). Read from a copy (Brave keeps it locked).
 */
// Chromium's key for "v10" (built in: "peanuts") or "v11" (the keyring's Brave Safe Storage).
const braveKeys = {};
async function braveKey(v) {
  if (braveKeys[v]) return braveKeys[v];
  let secret = "peanuts";
  if (v === "v11") {
    const out = await new Deno.Command("secret-tool", { args: ["lookup", "application", "brave"], stdin: "null", stdout: "piped", stderr: "null" }).output();
    secret = new TextDecoder().decode(out.stdout).trim();
    if (!secret) throw new Error("Brave's key isn't in the keyring (secret-tool lookup application brave)");
  }
  const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), "PBKDF2", false, ["deriveKey"]);
  return (braveKeys[v] = await crypto.subtle.deriveKey({ name: "PBKDF2", salt: new TextEncoder().encode("saltysalt"), iterations: 1, hash: "SHA-1" }, base, { name: "AES-CBC", length: 128 }, false, ["decrypt"]));
}

/**
 * Brave's saved passwords ("Login Data", read from a copy), decrypted: [{url, username, password}]
 * (those it's told never to save left out). Encrypted as its cookies are, without their hash.
 */
export async function bravePasswords(profile = braveProfile()) {
  const tmp = await Deno.makeTempFile({ suffix: ".db" });
  try {
    await Deno.copyFile(join(profile, "Login Data"), tmp);
    const db = new DatabaseSync(tmp, { readOnly: true });
    const rows = db.prepare("SELECT origin_url, signon_realm, username_value, password_value FROM logins WHERE blacklisted_by_user = 0").all();
    db.close();
    const out = [];
    for (const r of rows) {
      const enc = r.password_value instanceof Uint8Array ? r.password_value : new Uint8Array(r.password_value ?? []);
      if (enc.length < 4) continue;
      const v = new TextDecoder().decode(enc.subarray(0, 3));
      if (v !== "v10" && v !== "v11") continue;
      const plain = await crypto.subtle.decrypt({ name: "AES-CBC", iv: new Uint8Array(16).fill(32) }, await braveKey(v), enc.subarray(3)).catch(() => null);
      if (!plain) continue;
      out.push({ url: r.origin_url || r.signon_realm, username: r.username_value ?? "", password: new TextDecoder().decode(plain) });
    }
    return out;
  } finally {
    await Deno.remove(tmp).catch(() => {});
  }
}

export async function braveCookies(site, profile = braveProfile()) {
  site = String(site).toLowerCase().replace(/^\.+/, "");
  if (!/^[a-z0-9.-]+$/.test(site)) throw new Error("not a domain");
  const tmp = await Deno.makeTempFile({ suffix: ".db" });
  try {
    await Deno.copyFile(join(profile, "Cookies"), tmp);
    const db = new DatabaseSync(tmp, { readOnly: true });
    const version = Number(db.prepare("SELECT value FROM meta WHERE key = 'version'").get()?.value ?? 0);
    const rows = db.prepare("SELECT host_key, name, value, encrypted_value, path, CAST(expires_utc / 1000000 - 11644473600 AS INTEGER) AS expires, is_secure, is_httponly, samesite FROM cookies WHERE host_key = ? OR host_key = ? OR host_key LIKE ?")
      .all(site, `.${site}`, `%.${site}`);
    db.close();
    const keys = {};
    const keyOf = async (v) => {
      if (keys[v]) return keys[v];
      let secret = "peanuts";
      if (v === "v11") {
        const out = await new Deno.Command("secret-tool", { args: ["lookup", "application", "brave"], stdin: "null", stdout: "piped", stderr: "null" }).output();
        secret = new TextDecoder().decode(out.stdout).trim();
        if (!secret) throw new Error("Brave's key isn't in the keyring (secret-tool lookup application brave)");
      }
      const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), "PBKDF2", false, ["deriveKey"]);
      return (keys[v] = await crypto.subtle.deriveKey({ name: "PBKDF2", salt: new TextEncoder().encode("saltysalt"), iterations: 1, hash: "SHA-1" }, base, { name: "AES-CBC", length: 128 }, false, ["decrypt"]));
    };
    const cookies = [];
    for (const r of rows) {
      let value = r.value ?? "";
      const enc = r.encrypted_value instanceof Uint8Array ? r.encrypted_value : new Uint8Array(r.encrypted_value ?? []);
      if (!value && enc.length > 3) {
        const v = new TextDecoder().decode(enc.subarray(0, 3));
        if (v !== "v10" && v !== "v11") continue;
        const plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-CBC", iv: new Uint8Array(16).fill(32) }, await keyOf(v), enc.subarray(3)));
        value = new TextDecoder().decode(version >= 24 ? plain.subarray(32) : plain);
      }
      const expires = Number(r.expires) > 0 ? Number(r.expires) : undefined; // (seconds since 1970; none: the session's)
      cookies.push({
        name: r.name, value, domain: r.host_key, path: r.path || "/", secure: !!r.is_secure, httpOnly: !!r.is_httponly,
        ...({ 0: { sameSite: "None" }, 1: { sameSite: "Lax" }, 2: { sameSite: "Strict" } }[Number(r.samesite)] ?? {}),
        ...(expires ? { expires } : {}),
      });
    }
    return cookies;
  } finally {
    await Deno.remove(tmp).catch(() => {});
  }
}
