// The cameras phil knows: found on the local network (onvif.js), or added by
// address; named, logged into and forgotten by the user. Shared by phil's
// server (its sidebar lists them) and camview's (it shows one), which run in
// the same worker, so this module's state is one for both.
//
// Kept in ~/.config/phil/cameras.json (readable only by you: logins are in it):
// {"cameras": [{id, host, port, url, manufacturer, model, name, user,
// password, added, hidden, seen, invert, profile, absent}]}. `invert`: mounted upside
// down, its pan and tilt turned around (camview's toggle). `profile`: the stream
// picked for it (camview's quality; none: its biggest). `absent`: not found
// the last time it was looked for (off, gone): not listed until it's found
// again, with its name, login and the rest.
//
// A camera with nothing local (a Tuya one: its maker's cloud only) is
// {type: "rtsp", streams: [{token, name, url}], tuya: {deviceId, region,
// clientId, clientSecret}}: its video from go2rtc (which gets it through the
// cloud), its pan and tilt as Tuya cloud commands (tuya.js). Added by hand; the
// network scan leaves it alone. `hidden`: forgotten, so finding it again
// doesn't bring it back; `added`: by address, kept even when not found.
// A stream added by its URL (camview's wall, "Add a stream": an RTSP one, or a
// web one, http(s): MJPEG, HLS, MP4) is the same, with an id "stream:…".
// Looking for cameras checks those too (ffprobe): one that doesn't answer is
// `absent` like a camera not found. `disabled`: turned off in the wall's list,
// not shown anywhere else, kept. A page that plays a stream it's given on the
// spot (an rtsp.me embed: signed, for an hour, for this address) is kept as
// the page, and its stream asked for whenever it's played (RESOLVERS). Any
// other web page that isn't a stream is {type: "page", page}: the wall shows
// the page itself.
import { dirname, join } from "@std/path";
import * as onvif from "./onvif.js";

const RESCAN_MS = 10 * 60 * 1000; // looked for again at most this often, unless asked
const DETAILS_MS = 5 * 60 * 1000; // a camera's services and profiles: asked again after this

const file = () => join(Deno.env.get("XDG_CONFIG_HOME") ?? join(Deno.env.get("HOME") ?? "/", ".config"), "phil", "cameras.json");
let memory = null; // incognito, or when the file can't be written: the session's
let incognito = false;
let scanning = null, scannedAt = 0;
const listeners = new Set();
const details = new Map(); // id -> {at, value: Promise}

async function load() {
  if (memory) return structuredClone(memory);
  try {
    const { cameras } = JSON.parse(await Deno.readTextFile(file()));
    return Array.isArray(cameras) ? cameras : [];
  } catch {
    return [];
  }
}

async function save(cameras) {
  if (incognito) memory = cameras;
  else try {
    await Deno.mkdir(dirname(file()), { recursive: true });
    const tmp = `${file()}.${crypto.randomUUID().slice(0, 8)}.tmp`;
    await Deno.writeTextFile(tmp, JSON.stringify({ cameras }, null, 2) + "\n", { mode: 0o600 });
    await Deno.rename(tmp, file());
    memory = null;
  } catch {
    memory = cameras;
  }
  for (const fn of listeners) fn();
}

const idOf = (host, port) => `${host}:${port}`;
const shown = (c) => ({
  id: c.id, host: c.host, port: c.port, name: c.name || c.model || c.host, model: [c.manufacturer, c.model].filter(Boolean).join(" "),
  login: !!c.user, needsLogin: !!c.auth && !c.user, seen: c.seen ?? 0, invert: !!c.invert, profile: c.profile ?? null,
  buffer: BUFFERS.includes(c.buffer) ? c.buffer : "auto",
});
/**
 * A camera's buffer (mpv's: seconds of its stream read ahead, to ride out a network's hiccups),
 * or "auto": none on the local network, a second over the internet (camview's ui/app.js).
 */
export const BUFFERS = ["auto", 0, 0.3, 0.5, 1, 2, 5];
const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true });
const isStream = (c) => (c.type === "rtsp" && !c.tuya) || c.type === "page"; // added by its URL

/** The cameras for the sidebar and the wall (no logins), by name: not turned off, not gone. A page camera's has its `page`. */
export async function list() {
  return (await load()).filter((c) => !c.hidden && !c.absent && !c.disabled).map((c) => ({ ...shown(c), ...(c.page ? { page: c.page } : {}) })).sort(byName);
}

/**
 * Every camera (not forgotten), for the wall's list: with `state` ("on",
 * "offline": not found or not answering the last time they were looked for,
 * "off": turned off), `kind` ("network": found or added by address, "cloud":
 * Tuya, "stream": added by URL) and a stream's `url` (without its login).
 */
export async function all() {
  return (await load()).filter((c) => !c.hidden).map((c) => ({
    ...shown(c),
    state: c.disabled ? "off" : c.absent ? "offline" : "on",
    kind: c.tuya ? "cloud" : c.type === "page" ? "page" : isStream(c) ? "stream" : "network",
    ...(isStream(c) ? { url: withoutLogin(c.page ?? c.streams?.[0]?.url ?? "") } : {}),
  })).sort(byName);
}

const withoutLogin = (url) => {
  try {
    const u = new URL(url);
    u.username = u.password = "";
    return u.href;
  } catch {
    return url;
  }
};

/**
 * How ffmpeg and ffprobe open a stream: RTSP over TCP; a web one (MJPEG, HLS,
 * MP4 over http(s)) reconnecting when it drops. Either gives up after 5 s of nothing.
 */
export const inputArgs = (url, { probe = false } = {}) => /^rtsps?:/i.test(url)
  ? ["-rtsp_transport", "tcp", "-timeout", "5000000"]
  : ["-rw_timeout", "5000000", "-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "4",
    ...(/\.m3u8(\?|$)/i.test(url) && !probe ? ["-re"] : [])]; // HLS: read as it plays (one that isn't live would be read through at once; ffmpeg's, not ffprobe's)

// Pages that play a stream whose address they're given on the spot: how to get
// it ({url, until}: good till then). rtsp.me's embed: a session (a token and the
// server), then that server's stream for it (HLS, signed, about an hour).
const RESOLVERS = [{
  test: /^https?:\/\/(?:www\.)?rtsp\.me\/embed\/([\w-]+)/i,
  async resolve([page, id]) {
    const get = async (url) => {
      const res = await fetch(url, { headers: { referer: page, "user-agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`rtsp.me: ${res.status} ${res.statusText}`);
      return res.json();
    };
    const session = await get(`https://rtsp.me/api/embed/${id}/token/`);
    if (session.status !== "ok" || !session.token || !session.url) throw new Error(`rtsp.me: ${session.error ?? session.status ?? "no stream"}`);
    const stream = await get(`${session.url.replace(/\/$/, "")}/token/${session.token}`);
    if (!stream.hls) throw new Error("rtsp.me gave no stream");
    return { url: stream.hls, until: (stream.expires ?? session.expiresAt ?? 0) * 1000 - 60_000 };
  },
}];
const resolved = new Map(); // page -> {url, until}

/** The stream to play for `url`: itself, or the one a page (RESOLVERS) gives now. */
export async function playable(url) {
  const r = RESOLVERS.find((r) => r.test.test(url));
  if (!r) return url;
  const known = resolved.get(url);
  if (known && Date.now() < known.until) return known.url;
  const fresh = await r.resolve(r.test.exec(url));
  resolved.set(url, fresh);
  return fresh.url;
}

// Whether a web page is there (a page camera's check).
async function pageAnswers(url) {
  try {
    const res = await fetch(url, { headers: { "user-agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(10_000) });
    await res.body?.cancel();
    return res.ok;
  } catch {
    return false;
  }
}

// Whether a stream answers with video (ffprobe; 12 s at most: a cloud camera's goes through its maker first).
async function answers(url) {
  try {
    url = await playable(url);
    const out = await new Deno.Command("ffprobe", {
      args: ["-v", "error", ...inputArgs(url, { probe: true }), "-select_streams", "v", "-show_entries", "stream=codec_type", "-of", "csv=p=0", "-i", url],
      stdin: "null", stdout: "piped", stderr: "null", signal: AbortSignal.timeout(12_000),
    }).output();
    return out.success && new TextDecoder().decode(out.stdout).includes("video");
  } catch {
    return false;
  }
}

/** A stream by its URL (rtsp(s), or http(s): MJPEG, HLS, MP4…), named `name`; checked at once (offline if it doesn't answer). */
export async function addStream({ name, url }) {
  url = String(url ?? "").trim();
  let parsed;
  try {
    parsed = new URL(url);
  } catch { /* below */ }
  if (!parsed || !/^(rtsps?|https?):$/.test(parsed.protocol)) throw Object.assign(new Error("A stream's URL: rtsp://…, or http(s):// (MJPEG, HLS, MP4)"), { status: 400 });
  const id = `stream:${crypto.randomUUID().slice(0, 8)}`;
  const base = { id, host: parsed.hostname, port: parsed.port, name: String(name ?? "").trim().slice(0, 80) || parsed.hostname, added: true };
  const ok = await answers(url);
  // Not a stream, but a web page (a camera's page that plays it some way of its own): shown as the page.
  const page = !ok && /^https?:$/.test(parsed.protocol) && !RESOLVERS.some((r) => r.test.test(url)) ? await pageType(url) : false;
  const known = await load(); // (as it is now: the check took up to 12 s, and what changed meanwhile was written over)
  if (page) known.push({ ...base, type: "page", page: url, seen: Date.now() });
  else known.push({ ...base, type: "rtsp", streams: [{ token: "main", name: "Main", url }], absent: !ok, seen: ok ? Date.now() : 0 });
  await save(known);
  return (await all()).find((c) => c.id === id);
}

// Whether `url` is a web page (HTML) that's there.
async function pageType(url) {
  try {
    const res = await fetch(url, { headers: { "user-agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(10_000) });
    await res.body?.cancel();
    return res.ok && /text\/html|application\/xhtml/i.test(res.headers.get("content-type") ?? "");
  } catch {
    return false;
  }
}

/**
 * A paired phone's camera (phil's app as a camera: link.js), kept as a stream
 * with the id phone:<its id>: `cam` {name, url} (its RTSP address now, with its
 * login): added, or its address brought up to date (a name it was given here
 * kept); null: it's off, not listed (kept, for when it's on again); false: the
 * phone's forgotten, so is it.
 */
export async function phoneCamera(phoneId, cam) {
  const known = await load();
  const id = `phone:${phoneId}`;
  const c = known.find((x) => x.id === id);
  if (cam === false) {
    if (c) await save(known.filter((x) => x !== c));
    return;
  }
  if (!cam) {
    if (c && !c.absent) (c.absent = true), await save(known);
    return;
  }
  const u = new URL(cam.url);
  const stream = { token: "main", name: "Main", url: cam.url };
  if (c) {
    if (c.streams?.[0]?.url === cam.url && !c.absent && !c.hidden) return;
    Object.assign(c, { host: u.hostname, port: u.port, streams: [stream], absent: false, hidden: false, seen: Date.now() });
  } else {
    known.push({ id, type: "rtsp", phone: phoneId, host: u.hostname, port: u.port, name: cam.name, added: true, streams: [stream], seen: Date.now() });
  }
  details.delete(id);
  await save(known);
}

/** Removes a camera: a stream added by URL goes; one found or added by address is forgotten (finding it again doesn't bring it back). */
export async function remove(id) {
  const known = await load();
  const i = known.findIndex((c) => c.id === id);
  if (i === -1) throw Object.assign(new Error("No such camera"), { status: 404 });
  if (isStream(known[i])) known.splice(i, 1);
  else known[i].hidden = true;
  details.delete(id);
  await save(known);
}

/** A camera's record, with its login; throws if there's none. */
export async function get(id) {
  const c = (await load()).find((c) => c.id === id && !c.hidden);
  if (!c) throw Object.assign(new Error("No such camera"), { status: 404 });
  return c;
}

/** `fn` runs whenever the list changes. */
export function onChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/**
 * Looks for cameras (onvif.discover) and adds the new ones; at most every 10
 * minutes (`within`: another while) unless `force`. Resolves to the list.
 */
export function discover({ force = false, within = RESCAN_MS } = {}) {
  if (scanning) return scanning;
  if (!force && Date.now() - scannedAt < within) return list();
  scanning = (async () => {
    try {
      const known = await load();
      const before = new Set(known.map((c) => c.id));
      const extra = known.filter((c) => c.added && !c.hidden && c.type !== "rtsp" && c.type !== "page").map((c) => `${c.host}:${c.port}`); // (not streams added by URL)
      const found = await onvif.discover({ extra });
      let changed = false;
      const foundIds = new Set(found.map((f) => idOf(f.host, f.port)));
      // Not found in the sweep: asked twice more, given longer (a camera on Wi-Fi
      // can be slow to answer), then left out of the list until it's back.
      // Streams (added by URL, and cloud cameras' through go2rtc): whether they answer, all at once.
      await Promise.all(known.filter((c) => !c.hidden && !c.disabled && ((c.type === "rtsp" && c.streams?.length) || c.type === "page")).map(async (c) => {
        const ok = c.type === "page" ? await pageAnswers(c.page) : await answers(c.streams[0].url);
        if (ok) c.seen = Date.now();
        if (c.absent !== !ok) (c.absent = !ok), (changed = true);
      }));
      for (const c of known.filter((c) => !c.hidden && c.type !== "rtsp" && c.type !== "page" && !foundIds.has(c.id))) {
        let again = null;
        for (let i = 0; i < 2 && !again; i++) again = await onvif.probe(c.host, [c.port], loginOf(c), { wait: 2500 }).catch(() => null);
        if (again) found.push(again), foundIds.add(c.id);
        else if (!c.absent) (c.absent = true), (changed = true);
      }
      for (const f of found) {
        const id = idOf(f.host, f.port);
        const c = known.find((c) => c.id === id);
        if (!c) {
          known.push({ id, host: f.host, port: f.port, url: f.url, manufacturer: f.manufacturer, model: f.model, name: f.name ?? "", auth: f.auth, seen: Date.now() });
          changed = true;
        } else if (!c.hidden) {
          Object.assign(c, { url: f.url, seen: Date.now(), auth: f.auth && !c.user, absent: false, ...(f.model ? { manufacturer: f.manufacturer, model: f.model } : {}) });
          if (!c.name && f.name) c.name = f.name;
          changed = true;
        }
      }
      // What the scan found, put into the list as it is now, not written over it as it was when the
      // scan began (5 to 30 s before: a camera turned off, named or given its login meanwhile was put back).
      if (changed) {
        const now = await load(), foundBy = new Map(found.map((f) => [idOf(f.host, f.port), f]));
        for (const c of known) {
          const n = now.find((x) => x.id === c.id), f = foundBy.get(c.id);
          if (!n) {
            if (!before.has(c.id)) now.push(c); // (new; one that was there and isn't was removed meanwhile)
            continue;
          }
          if (c.seen) n.seen = c.seen;
          if (c.absent !== undefined) n.absent = c.absent;
          if (f && !n.hidden) {
            Object.assign(n, { url: f.url, auth: f.auth && !n.user, ...(f.model ? { manufacturer: f.manufacturer, model: f.model } : {}) });
            if (!n.name && f.name) n.name = f.name;
          }
        }
        await save(now);
      }
      return list();
    } finally {
      scannedAt = Date.now();
      scanning = null;
    }
  })();
  return scanning;
}

/** A camera at an address ("host" or "host:port"), added if it speaks ONVIF. */
export async function add(address, login = {}) {
  const a = onvif.parseAddress(address);
  if (!a) throw Object.assign(new Error("An address, like 192.168.1.20 or camera.local:8899"), { status: 400 });
  const f = await onvif.probe(a.host, a.ports, login);
  if (!f) throw Object.assign(new Error(`No ONVIF camera answers at ${address}`), { status: 404 });
  const known = await load();
  const id = idOf(f.host, f.port);
  const c = known.find((c) => c.id === id);
  const fields = { url: f.url, manufacturer: f.manufacturer, model: f.model, auth: f.auth && !login.user, added: true, hidden: false, absent: false, seen: Date.now(), ...(login.user ? login : {}) };
  if (c) Object.assign(c, fields);
  else known.push({ id, host: f.host, port: f.port, name: f.name ?? "", ...fields });
  await save(known);
  return shown(known.find((c) => c.id === id));
}

/** Changes a camera: {name}, {user, password} (checked first: rejected if the camera says no), {hidden}, {disabled}, {invert}, {profile}, {buffer}. */
export async function update(id, changes) {
  let known = await load();
  let c = known.find((c) => c.id === id);
  if (!c) throw Object.assign(new Error("No such camera"), { status: 404 });
  if ("user" in changes) {
    const login = { user: String(changes.user ?? ""), password: String(changes.password ?? "") };
    let info;
    try {
      info = await onvif.deviceInfo(c.url, login);
      await onvif.services(c.url, login); // device information is often open to all: this one usually isn't
    } catch (err) {
      throw Object.assign(new Error(err.auth ? "The camera didn't take that user name and password" : err.message), { status: 403 });
    }
    // (The list as it is now: the camera was asked meanwhile, and what changed then was written over.)
    known = await load();
    c = known.find((c) => c.id === id);
    if (!c) throw Object.assign(new Error("No such camera"), { status: 404 });
    Object.assign(c, { manufacturer: info.manufacturer || c.manufacturer, model: info.model || c.model }, login, { auth: false });
  }
  if ("name" in changes) c.name = String(changes.name ?? "").trim().slice(0, 80);
  if ("hidden" in changes) c.hidden = !!changes.hidden;
  if ("disabled" in changes) {
    c.disabled = !!changes.disabled;
    if (!c.disabled) c.absent = false; // turned on: shown (looking again says if it's there)
  }
  if ("invert" in changes) c.invert = !!changes.invert;
  if ("buffer" in changes) c.buffer = BUFFERS.includes(changes.buffer) && changes.buffer !== "auto" ? changes.buffer : undefined;
  if ("profile" in changes) { // the stream picked for it (camview's quality), wherever it's shown
    c.profile = typeof changes.profile === "string" && changes.profile ? changes.profile.slice(0, 200) : undefined;
    return (await save(known), shown(c)); // (its details stay: nothing about the camera changed)
  }
  details.delete(id);
  await save(known);
  return shown(c);
}

const loginOf = (c) => (c.user ? { user: c.user, password: c.password ?? "" } : {});

/**
 * What camview needs of a camera: {camera, services, profiles, ptz} (ptz:
 * {zoom, presets, home} or null). Asked of the camera, kept for 5 minutes.
 */
export async function info(id) {
  const cached = details.get(id);
  if (cached && Date.now() - cached.at < DETAILS_MS) return cached.value;
  const value = (async () => {
    const c = await get(id);
    if (c.type === "page") throw Object.assign(new Error("It's a web page, shown as it is (the wall)"), { status: 400 });
    if (c.type === "rtsp") { // its streams as given; PTZ if it's a Tuya camera
      const profiles = (c.streams ?? []).map((s) => ({ token: s.token, name: s.name, width: s.width ?? 0, height: s.height ?? 0, encoding: "", ptz: !!c.tuya }));
      if (!profiles.length) throw new Error("The camera has no streams set");
      return { camera: shown(c), services: {}, profiles, ptz: c.tuya ? { zoom: false, presets: 0, home: false } : null };
    }
    const login = loginOf(c);
    const svc = await onvif.services(c.url, login);
    if (!svc.media) throw new Error("The camera has no video service");
    const profiles = await onvif.profiles(svc.media, login);
    if (!profiles.length) throw new Error("The camera has no video profiles");
    const ptz = svc.ptz && profiles.some((p) => p.ptz) ? await onvif.ptzAbilities(svc.ptz, login).catch(() => ({ zoom: false, presets: 0, home: false })) : null;
    return { camera: shown(c), services: svc, profiles, ptz };
  })();
  details.set(id, { at: Date.now(), value });
  value.catch(() => details.delete(id));
  return value;
}

/** The RTSP URL of a camera's profile (`token`; default its best), with its login in it. */
export async function rtspUrl(id, token = null) {
  const c = await get(id);
  if (c.type === "page") throw Object.assign(new Error("It's a web page, shown as it is (the wall)"), { status: 400 });
  if (c.type === "rtsp") return await playable(((c.streams ?? []).find((s) => s.token === token) ?? c.streams[0]).url);
  const { services, profiles } = await info(id);
  const profile = profiles.find((p) => p.token === token) ?? profiles[0];
  const uri = new URL(await onvif.streamUri(services.media, profile.token, loginOf(c)));
  if (c.user && !uri.username) {
    uri.username = encodeURIComponent(c.user);
    uri.password = encodeURIComponent(c.password ?? "");
  }
  return uri.href;
}

/**
 * Whether it answers, asked now: {control} (its ONVIF device service: null for a stream added by
 * its URL), {video} (its RTSP server answers a request at all: null for a web stream), {restart}
 * (it can be restarted from here: an ONVIF camera). A camera that answers but whose video doesn't
 * is one whose streaming has stuck (cheap cameras' firmware): restarting it brings it back.
 */
export async function health(id) {
  const c = await get(id);
  const onvifCamera = c.type !== "rtsp" && c.type !== "page" && !!c.url;
  const control = onvifCamera ? await onvif.deviceInfo(c.url, loginOf(c)).then(() => true, () => false) : null;
  let video = null;
  const url = await rtspUrl(id).catch(() => null);
  // (Three tries, a second apart: one refused can be its few viewers' places taken a moment.)
  if (url && /^rtsps?:/.test(url)) {
    for (let i = 0; i < 3 && !video; i++) video = (i && (await new Promise((r) => setTimeout(r, 1000))), await rtspAnswers(new URL(url)));
  }
  else if (onvifCamera && control) video = false; // (no stream address: its media service doesn't answer)
  return { control, video, restart: onvifCamera };
}

// Whether the RTSP server at `u` answers an OPTIONS request (any RTSP reply, in 4 s).
async function rtspAnswers(u) {
  let conn;
  const connecting = Deno.connect({ hostname: u.hostname, port: Number(u.port) || 554 });
  try {
    conn = await Promise.race([connecting, new Promise((r) => setTimeout(() => r(null), 4000))]);
    if (!conn) {
      connecting.then((c) => c.close(), () => {}); // too slow: closed whenever it does connect (left open, it held one of the camera's few places)
      return false;
    }
    await conn.write(new TextEncoder().encode(`OPTIONS ${u.protocol}//${u.host}${u.pathname} RTSP/1.0\r\nCSeq: 1\r\nUser-Agent: phil\r\n\r\n`));
    const buf = new Uint8Array(64);
    const n = await Promise.race([conn.read(buf), new Promise((r) => setTimeout(() => r(null), 4000))]);
    return !!n && new TextDecoder().decode(buf.subarray(0, n)).startsWith("RTSP/");
  } catch {
    return false;
  } finally {
    try {
      conn?.close();
    } catch { /* closed */ }
  }
}

/** It restarted (an ONVIF camera: SystemReboot): its message ("Rebooting in 30 seconds."). */
export async function restart(id) {
  const c = await get(id);
  if (c.type === "rtsp" || c.type === "page" || !c.url) throw Object.assign(new Error("It can't be restarted from here"), { status: 400 });
  return await onvif.reboot(c.url, loginOf(c));
}

/**
 * A camera's profile's HLS stream, for the page to play itself (hls.js, as a
 * browser does: smooth, where ffmpeg's re-packing of 4 s pieces stuttered), or
 * null: not HLS, or with a login in its URL (which a page can't fetch).
 */
export async function hlsUrl(id, token = null) {
  const c = await get(id);
  if (c.type !== "rtsp") return null;
  const stream = (c.streams ?? []).find((s) => s.token === token) ?? c.streams?.[0];
  if (!stream || !/^https?:/i.test(stream.url)) return null;
  const url = new URL(await playable(stream.url));
  return /\.m3u8$/i.test(url.pathname) && !url.username ? url.href : null;
}

/** The PTZ service and profile token for a camera, and its login: for onvif.move() and the rest. */
export async function ptzOf(id) {
  const c = await get(id);
  if (c.type === "rtsp") {
    if (!c.tuya) throw Object.assign(new Error("This camera can't pan, tilt or zoom"), { status: 400 });
    return { tuya: c.tuya, invert: !!c.invert };
  }
  const { services, profiles, ptz } = await info(id);
  if (!ptz) throw Object.assign(new Error("This camera can't pan, tilt or zoom"), { status: 400 });
  return { url: services.ptz, token: (profiles.find((p) => p.ptz) ?? profiles[0]).token, login: loginOf(c), invert: !!c.invert };
}

/** Incognito: nothing is written; changes last the session. */
export async function keepInMemory() {
  memory = await load();
  incognito = true;
}
