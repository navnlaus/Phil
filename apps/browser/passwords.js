// Saved passwords (normal windows' logins): each encrypted (AES-256-GCM) in the browser's store
// (store.js: its passwords table), with a key kept in the desktop's keyring (secret-tool:
// "application phil-browser", made the first time it's needed): the store alone is no use to
// anyone who has it. Their passwords decrypted only one at a time, as one's filled in.

const ATTRS = ["application", "phil-browser", "purpose", "passwords"];
let key = null;

async function secretTool(args, input = null) {
  const child = new Deno.Command("secret-tool", { args, stdin: input === null ? "null" : "piped", stdout: "piped", stderr: "piped" }).spawn();
  if (input !== null) {
    const w = child.stdin.getWriter();
    await w.write(new TextEncoder().encode(input));
    await w.close();
  }
  const out = await child.output();
  return { ok: out.success, text: new TextDecoder().decode(out.stdout).trim(), error: new TextDecoder().decode(out.stderr).trim() };
}

/** The key (the keyring's; made and put there the first time). */
// (Asked for once: two first asks at the same moment each made a key, the second's put over the
// first's in the keyring, what the first sealed never opened again.)
let asking = null;
function keyOf() {
  return (asking ??= findKey().catch((err) => {
    asking = null;
    throw err;
  }));
}
async function findKey() {
  if (key) return key;
  let found = await secretTool(["lookup", ...ATTRS]).catch(() => null);
  if (!found) throw Object.assign(new Error("secret-tool isn't installed (libsecret): passwords can't be kept safely"), { status: 501 });
  if (!found.text) {
    const raw = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
    const stored = await secretTool(["store", "--label", "phil browser: saved passwords' key", ...ATTRS], raw);
    if (!stored.ok) throw Object.assign(new Error(`the keyring wouldn't keep its key (${stored.error || "locked?"})`), { status: 503 });
    found = await secretTool(["lookup", ...ATTRS]);
    if (found.text !== raw) throw Object.assign(new Error("the keyring didn't give its key back"), { status: 503 });
  }
  const bytes = Uint8Array.from(atob(found.text), (c) => c.charCodeAt(0));
  key = await crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
  return key;
}

/** `password` encrypted: base64 of its IV then the ciphertext. */
export async function seal(password) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await keyOf(), new TextEncoder().encode(password)));
  const all = new Uint8Array(12 + ct.length);
  all.set(iv);
  all.set(ct, 12);
  return btoa(String.fromCharCode(...all));
}

/** A sealed password, decrypted. */
export async function open(sealed) {
  const all = Uint8Array.from(atob(sealed), (c) => c.charCodeAt(0));
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: all.subarray(0, 12) }, await keyOf(), all.subarray(12));
  return new TextDecoder().decode(plain);
}

/** A login's site, as it's kept: its origin ("https://example.com"), or null. */
export function originOf(url) {
  try {
    const u = new URL(url);
    return /^https?:$/.test(u.protocol) ? u.origin : null;
  } catch {
    return null;
  }
}
