// Saved sessions: a window's tabs, its profile's cookies (logins with them) and its sites' local
// storage, in a file of its own, encrypted with a passphrase ($XDG_DATA_HOME/phil/sessions/
// <name>.philsession). Nothing of it readable without the passphrase, not even its tabs: the
// file is a line saying what it is, a line of how it's encrypted (PBKDF2-SHA-256 of the
// passphrase, its salt and count; AES-256-GCM, its IV), then the data (JSON, encrypted).

import { join } from "@std/path";

const MAGIC = "phil-session 1";
const ITERATIONS = 600_000;

export const sessionsDir = () => join(Deno.env.get("XDG_DATA_HOME") || join(Deno.env.get("HOME") ?? "/", ".local", "share"), "phil", "sessions");

const b64 = (bytes) => btoa(String.fromCharCode(...bytes));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function keyOf(passphrase, salt, iterations) {
  const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(passphrase), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

/** A file's name for `name` (letters, digits, spaces, - and _ kept). */
export function fileName(name) {
  const safe = String(name).replace(/[^\p{L}\p{N} _-]/gu, "").trim().slice(0, 80) || "session";
  return `${safe}.philsession`;
}

/** `data` saved as `name`, encrypted with `passphrase`: its path. (Not over another unless `replace`.) */
export async function save(name, passphrase, data, { replace = false, file = null } = {}) {
  if (!passphrase) throw Object.assign(new Error("A passphrase is needed"), { status: 400 });
  await Deno.mkdir(sessionsDir(), { recursive: true, mode: 0o700 });
  const path = file && ownFile(file) ? file : join(sessionsDir(), fileName(name)); // (`file`: that one, saved over)
  if (!replace && (await Deno.stat(path).catch(() => null))) throw Object.assign(new Error(`There's a session called “${name}” already`), { status: 409 });
  const salt = crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await keyOf(passphrase, salt, ITERATIONS);
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(JSON.stringify(data))));
  const head = new TextEncoder().encode(`${MAGIC}\n${JSON.stringify({ kdf: "PBKDF2-SHA-256", salt: b64(salt), iterations: ITERATIONS, cipher: "AES-256-GCM", iv: b64(iv) })}\n`);
  const out = new Uint8Array(head.length + sealed.length);
  out.set(head);
  out.set(sealed, head.length);
  const tmp = `${path}.tmp`;
  await Deno.writeFile(tmp, out, { mode: 0o600 });
  await Deno.rename(tmp, path);
  return path;
}

/** The session in the file at `path`, decrypted with `passphrase` (a wrong one: an error saying so). */
export async function load(path, passphrase) {
  const bytes = await Deno.readFile(path);
  const nl1 = bytes.indexOf(10), nl2 = bytes.indexOf(10, nl1 + 1);
  if (nl1 < 0 || nl2 < 0 || new TextDecoder().decode(bytes.subarray(0, nl1)) !== MAGIC) throw Object.assign(new Error("It's not a saved session"), { status: 400 });
  const h = JSON.parse(new TextDecoder().decode(bytes.subarray(nl1 + 1, nl2)));
  const key = await keyOf(passphrase, unb64(h.salt), h.iterations);
  let plain;
  try {
    plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(h.iv) }, key, bytes.subarray(nl2 + 1));
  } catch {
    throw Object.assign(new Error("The passphrase is wrong (or the file's damaged)"), { status: 403 });
  }
  return JSON.parse(new TextDecoder().decode(plain));
}

/** The saved sessions: [{name, file, saved, size}], the latest saved first. */
export async function list() {
  const out = [];
  try {
    for await (const e of Deno.readDir(sessionsDir())) {
      if (!e.isFile || !e.name.endsWith(".philsession")) continue;
      const file = join(sessionsDir(), e.name);
      const st = await Deno.stat(file).catch(() => null);
      out.push({ name: e.name.replace(/\.philsession$/, ""), file, saved: st?.mtime?.getTime() ?? 0, size: st?.size ?? 0 });
    }
  } catch { /* none yet */ }
  return out.sort((a, b) => b.saved - a.saved);
}

/** Whether `path` is a session file of the folder's (what the API may read or delete). */
export const ownFile = (path) => typeof path === "string" && path.startsWith(sessionsDir() + "/") && path.endsWith(".philsession") && !path.includes("/../");
