// musicview's server: the library (library.js) of the folders marked as music
// (phil's metadata.json: a folder's Properties, "A music folder"), the songs and
// their cover art, and the radio stations (radio.js). Runs in the engine's
// server worker (engine/server.js).
//   GET    /api/library            every song, the music folders (away: not there now), the scan under way;
//                                  a scan starts when the last was a while ago
//   POST   /api/scan               the music folders scanned now (a folder just marked as music, Rescan)
//   GET    /api/events             the scan as it goes ("scan": {root, done, total}), "library" when
//                                  it's done, and the player as it changes ("player") (server-sent events)
//   GET    /api/file?path=         a song, to play
//   GET    /api/cover?path=        its cover art, album-sized (kept once made)
//   GET    /api/stations           the radio stations; POST {name, url, homepage, image, genre,
//                                  description}: one added; PUT {id, ...}: one changed; DELETE ?id=
//   POST   /api/stations/somafm    SomaFM's stations added (again: new ones too)
//   GET    /api/radio/stream?id=   a station's stream, through here
//   GET    /api/radio/now?id=      what's playing on it
//   GET    /api/radio/logo?id=     its logo (kept once fetched)
//   GET    /api/player             the player (player.js): what's playing, Next up, paused, where it is...
//   POST   /api/player             {cmd, ...}: toggle, play, pause, next, previous, stop, seek {at},
//                                  volume {value}, shuffle {on}, repeat {mode}, songs {paths, at} (played),
//                                  station {id}, queueNext {paths}, queueAdd {paths}, playAt {i},
//                                  remove {i}, clearNext, files {paths, at} (any songs, in the music
//                                  folders or not: phil's, a song double-clicked); the player as it is then
//   GET    /api/view               how musicview was left (tab, sort...); PUT: changed
//   POST   /api/show               {path}: a song in its folder, in a phil window
//
// What was played last ($XDG_STATE_HOME/phil/music-last.json: {song: {path, title, artist, album}}
// or {station: {id, name}}, and when), kept through the engine's restarts: the bar's widget shows
// it when nothing plays, and `musicview play-last` plays it again. Not incognito.
//
// What's playing, for the bar (Omarchy's: the phil-music widget, data/omarchy-bar/phil-music):
// $XDG_RUNTIME_DIR/phil/music.json, {pid, updated, now ({title, artist, album, station}, or
// null: nothing), paused, position, duration, volume}, written as the player changes (as it
// plays: once a second, its position) and every 10 seconds while there's something in it:
// `updated` going stale means this engine is gone. Not incognito.
//
// The control socket (`musicview play`, `musicview --album NAME`...: launch.js) drives the player
// too: {to: "musicview", player: {cmd, album, artist, genre, song, station, shuffle, volume}};
// cmd also next-station and previous-station (the radio's list, round).
//
// Incognito (the engine's profile): the library's read, never written.
import { basename, dirname, join } from "@std/path";
import { httpError, json, serveFile, text } from "../../engine/http.js";
import { ask } from "../../engine/instance.js";
import { serverConfig } from "../phil/launch.js";
import { Hooks, metadataFile } from "../phil/hooks.js";
import { coverFile } from "./covers.js";
import { mediaKind } from "../../engine/media.js";
import { readAudio } from "../phil/audio.js";
import { Library, scan, onFilesChanged, songOf } from "./library.js";
import { logo, nowPlaying, somafmStations, stream } from "./radio.js";
import { Player } from "./player.js";

export const UI_DIR = new URL("./ui/", import.meta.url);
const SCAN_EVERY_MS = 5 * 60_000; // the library opened: the music folders scanned again if the last scan was longer ago

export function createServer({ profile = {}, controlSocket = null }) {
  const config = serverConfig(profile);
  const hooks = new Hooks(metadataFile(config.settingsFile), { persist: !config.incognito }); // (phil's: a folder's Properties)
  const library = new Library(join(dirname(config.stateFile), "music.sqlite"), { write: !config.incognito });
  const coversDir = join(config.thumbDir, "music-covers");
  const logosDir = join(dirname(config.stateFile), "radio-logos");
  const listeners = new Set(); // /api/events
  let scanning = null, lastScan = 0;

  // The player (player.js): its volume, shuffle and repeat kept as they're left.
  const kept = JSON.parse(library.get("player") ?? "{}");
  let keptNow = JSON.stringify(kept);
  // A queue's mark: other when it is (its length, and every path or station in it, in order).
  let toldQueue = null;
  const queueMark = (queue) => {
    let h = 2166136261;
    for (const q of queue) {
      const s = q.song?.path ?? q.station?.id ?? "";
      for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
      h = Math.imul(h ^ 10, 16777619);
    }
    return `${queue.length}:${h >>> 0}`;
  };
  const player = new Player({
    runtimeDir: join(Deno.env.get("XDG_RUNTIME_DIR") || "/tmp", "phil"),
    ...kept,
    onChange: (state) => {
      // (Its queue told only when it's another: every page has it, from when it came or since. It
      // went with every word of where the song is, each second: a library's, megabytes a second.)
      const queue = queueMark(state.queue);
      tell("player", queue === toldQueue ? { ...state, queue: undefined } : state);
      toldQueue = queue;
      writeBar(state);
      keepLast(state);
      if (state.now?.station) lastStation = state.now.station.id;
      const keep = JSON.stringify({ volume: state.volume, shuffle: state.shuffle, repeat: state.repeat });
      if (keep !== keptNow) library.set("player", keptNow = keep);
    },
  });
  // (mpv goes with the engine: player.js's shell, its stdin closed.)

  // The bar's file (above).
  const barFile = config.incognito ? null : join(Deno.env.get("XDG_RUNTIME_DIR") || "/tmp", "phil", "music.json");
  let barWriting = Promise.resolve(), barBeat = 0, barHad = false;
  // (Nothing in the player, as before: not written, the file maybe another engine's, playing.)
  function writeBar(s, { force = false } = {}) {
    if (!barFile || (!s.now && !barHad && !force)) return;
    barHad = !!s.now;
    const song = s.now?.song, station = s.now?.station;
    const now = song ? { title: song.title || basename(song.path).replace(/\.[^.]+$/, ""), artist: song.artist || song.albumArtist || null, album: song.album || null }
      : station ? { station: station.name, title: s.now.playing?.title || null, artist: s.now.playing?.artist || null } : null;
    const data = JSON.stringify({ pid: Deno.pid, updated: Date.now(), now, paused: s.paused, position: s.position, duration: s.duration, volume: s.volume }) + "\n";
    barWriting = barWriting.then(async () => {
      await Deno.mkdir(dirname(barFile), { recursive: true });
      const tmp = `${barFile}.${crypto.randomUUID().slice(0, 8)}.tmp`;
      await Deno.writeTextFile(tmp, data);
      await Deno.rename(tmp, barFile);
    }).catch(() => {}); // (no runtime folder: no bar)
    clearInterval(barBeat);
    barBeat = now ? setInterval(() => writeBar(player.state()), 10_000) : 0;
  }
  let lastStation = null; // the station played last (next-station goes on from it)
  // What was played last (above), written as it changes.
  const lastFile = config.incognito ? null : join(dirname(config.stateFile), "music-last.json");
  let lastKept = "";
  function keepLast(s) {
    const song = s.now?.song, station = s.now?.station;
    if (!lastFile || (!song && !station)) return;
    const last = song ? { song: { path: song.path, title: song.title || basename(song.path).replace(/\.[^.]+$/, ""), artist: song.artist || song.albumArtist || null, album: song.album || null } }
      : { station: { id: station.id, name: station.name } };
    const key = JSON.stringify(last);
    if (key === lastKept) return;
    lastKept = key;
    const tmp = `${lastFile}.${crypto.randomUUID().slice(0, 8)}.tmp`;
    Deno.writeTextFile(tmp, JSON.stringify({ ...last, at: Date.now() }) + "\n").then(() => Deno.rename(tmp, lastFile)).catch(() => {});
  }
  const songsByPath = () => new Map(library.songs().map((s) => [s.path, s]));
  const songsAt = (paths) => {
    const all = songsByPath();
    return (Array.isArray(paths) ? paths : []).map((p) => all.get(p)).filter(Boolean);
  };

  // Any songs, by their paths (phil's: a song double-clicked, then the rest of its folder),
  // played from the `at`th: the library's where it has them, else their tags read here (that
  // one's first, the others' as it plays).
  async function playFiles(paths, at) {
    const list = (Array.isArray(paths) ? paths : []).filter((p) => typeof p === "string" && p.startsWith("/") && mediaKind(p) === "audio");
    if (!list.length) throw httpError(400, "No songs");
    const all = songsByPath();
    const unread = new Set();
    const songs = list.map((p) => all.get(p) ?? (unread.add(p), { path: p }));
    const read = async (song) => unread.delete(song.path) && Object.assign(song, songOf(song.path, await readAudio(song.path).catch(() => null)));
    const i = Math.max(0, Math.min(list.length - 1, Number(at) || 0));
    await read(songs[i]);
    await player.playList(songs, i);
    if (!unread.size) return;
    (async () => {
      for (const song of songs) await read(song);
      player.songsRead();
    })();
  }

  const tell = (event, data) => {
    const line = new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    for (const c of listeners) {
      try {
        c.enqueue(line);
      } catch {
        listeners.delete(c);
      }
    }
  };

  // Nothing yet: what an engine before this one left, gone; not another's still running (one
  // retired by an install, its music playing on).
  if (barFile) {
    Deno.readTextFile(barFile).then((t) => JSON.parse(t).pid).catch(() => null)
      .then((pid) => pid && pid !== Deno.pid && Deno.stat(`/proc/${pid}`).then(() => true, () => false))
      .then((other) => other || player.at >= 0 || writeBar(player.state(), { force: true }));
  }

  // SomaFM's stations, the first time (somafm.json).
  if (!library.get("somafm")) {
    Deno.readTextFile(new URL("./somafm.json", import.meta.url)).then((t) => {
      for (const s of JSON.parse(t).stations) library.putStation(s);
      library.set("somafm", String(Date.now()));
    }).catch(() => {});
  }

  const musicRoots = async () => Object.entries(await hooks.all()).filter(([, m]) => m?.music === true).map(([p]) => p).sort();
  const roots = async () => Promise.all((await musicRoots()).map(async (path) => ({ path, away: !(await Deno.stat(path).then((s) => s.isDirectory, () => false)) })));

  // Files changed in a music folder (filesChanged: phil copied, moved or deleted
  // some): read again soon (what's new or changed is read; what's gone, removed).
  let again = false, soon = 0;
  onFilesChanged(async (paths) => {
    const roots = await musicRoots();
    const inside = (p, r) => p === r || p.startsWith(r + "/") || r.startsWith(p + "/");
    if (!paths.some((p) => roots.some((r) => inside(p, r)))) return;
    clearTimeout(soon);
    soon = setTimeout(() => (scanning ? (again = true) : rescan()), 1000);
  });

  function rescan() {
    if (scanning) return;
    scanning = { done: 0, total: 0 };
    lastScan = Date.now();
    (async () => {
      try {
        await scan(library, await musicRoots(), { progress: (p) => tell("scan", scanning = p) });
      } catch (err) {
        console.error(`musicview: scanning: ${err.message}`);
      } finally {
        scanning = null;
        tell("library", {});
        if (again) (again = false), rescan(); // (more came while it read)
      }
    })();
  }

  const stationOf = (url) => {
    const s = library.station(url.searchParams.get("id") ?? "");
    if (!s) throw httpError(404, "No such station");
    return s;
  };

  const station = (body, id) => {
    const name = String(body.name ?? "").trim(), address = String(body.url ?? "").trim();
    if (!name) throw httpError(400, "A name, please");
    if (!/^https?:\/\/\S+$/i.test(address)) throw httpError(400, "Its address: an http:// or https:// one (a stream, or a .pls or .m3u playlist)");
    const opt = (k) => (String(body[k] ?? "").trim() || null);
    return { id, name, url: address, homepage: opt("homepage"), image: opt("image"), genre: opt("genre"), description: opt("description"), nowPlaying: opt("nowPlaying") };
  };

  // A page's command to the player.
  function command(b) {
    switch (b.cmd) {
      case "toggle": return player.toggle();
      case "play": return player.play();
      case "pause": return player.pause();
      case "next": return player.next();
      case "previous": return player.previous();
      case "stop": return player.stop();
      case "seek": return player.seek(Number(b.at) || 0);
      case "volume": return player.setVolume(Number(b.value));
      case "shuffle": return player.setShuffle(b.on);
      case "repeat": return player.setRepeat(b.mode);
      case "songs": return player.playList(songsAt(b.paths), Number(b.at) || 0);
      case "station": {
        const s = library.station(String(b.id ?? ""));
        if (!s) throw httpError(404, "No such station");
        return player.playStation(s);
      }
      case "queueNext": return player.queueNext(songsAt(b.paths));
      case "queueAdd": return player.queueAdd(songsAt(b.paths));
      case "playAt": return player.playAt(Number(b.i));
      case "remove": return player.remove(Number(b.i));
      case "clearNext": return player.clearNext();
      case "files": return playFiles(b.paths, b.at);
      default: throw httpError(400, `No command ${b.cmd}`);
    }
  }

  // `musicview ...` on the command line (launch.js): {cmd} as the page's, or what to play by
  // its name: an album, an artist, a genre, a song, a station. Answers {ok, say}: what's done.
  async function fromCommandLine(p) {
    const said = () => {
      const s = player.state();
      if (!s.now) return "Nothing playing";
      const what = s.now.song ? [s.now.song.title || s.now.song.path.split("/").pop(), s.now.song.artist].filter(Boolean).join(" — ")
        : [s.now.station.name, s.now.playing && [s.now.playing.artist, s.now.playing.title].filter(Boolean).join(" — ")].filter(Boolean).join(": ");
      return `${s.paused ? "Paused" : "Playing"}: ${what}`;
    };
    if (p.cmd === "status") return { ok: true, say: said() };
    if (p.volume !== undefined) await player.setVolume(Number(p.volume));
    if (p.shuffle !== undefined && !(p.album || p.artist || p.genre || p.song)) player.setShuffle(p.shuffle);
    const pick = (items, name, of) => {
      const q = String(name).toLowerCase();
      return items.find((x) => of(x).toLowerCase() === q) ?? items.find((x) => of(x).toLowerCase().startsWith(q)) ?? items.find((x) => of(x).toLowerCase().includes(q));
    };
    if (p.station) {
      const all = library.stations();
      const s = all.find((x) => x.id === p.station || x.id === `somafm:${p.station}`) ?? pick(all, p.station, (x) => x.name);
      if (!s) return { ok: false, error: `No station called ${p.station}` };
      await player.playStation(s);
      return { ok: true, say: `Playing ${s.name}` };
    }
    if (p.album || p.artist || p.genre || p.song) {
      const songs = library.songs();
      const artistOf = (s) => s.albumArtist || s.artist || "";
      const order = (a, b) => (a.album ?? "").localeCompare(b.album ?? "") || (a.disc ?? 1) - (b.disc ?? 1) || (a.track ?? 1e6) - (b.track ?? 1e6);
      let list, what;
      if (p.album) {
        const hit = pick(songs.filter((s) => s.album), p.album, (s) => s.album);
        if (!hit) return { ok: false, error: `No album called ${p.album}` };
        list = songs.filter((s) => s.album === hit.album && artistOf(s) === artistOf(hit));
        what = `${hit.album}${artistOf(hit) ? ` by ${artistOf(hit)}` : ""}`;
      } else if (p.artist) {
        const hit = pick(songs.filter((s) => artistOf(s)), p.artist, artistOf) ?? pick(songs.filter((s) => s.artist), p.artist, (s) => s.artist);
        if (!hit) return { ok: false, error: `No artist called ${p.artist}` };
        const name = artistOf(hit);
        list = songs.filter((s) => artistOf(s) === name || s.artist === name);
        what = name;
      } else if (p.genre) {
        const hit = pick(songs.filter((s) => s.genre), p.genre, (s) => s.genre);
        if (!hit) return { ok: false, error: `No genre called ${p.genre}` };
        list = songs.filter((s) => s.genre === hit.genre);
        what = hit.genre;
      } else {
        const hit = pick(songs, p.song, (s) => s.title || s.path.split("/").pop());
        if (!hit) return { ok: false, error: `No song called ${p.song}` };
        list = [hit];
        what = hit.title || hit.path.split("/").pop();
      }
      list.sort(order);
      if (p.shuffle !== undefined) player.setShuffle(p.shuffle);
      await player.playList(list, 0);
      return { ok: true, say: `Playing ${what} (${list.length} song${list.length === 1 ? "" : "s"})` };
    }
    // The next (or previous) station in the list, after the one playing (none playing: after the
    // last one played; none yet: the first), round to the start again.
    if (p.cmd === "next-station" || p.cmd === "previous-station") {
      const all = library.stations();
      if (!all.length) return { ok: false, error: "No radio stations" };
      const at = all.findIndex((s) => s.id === (player.state().now?.station?.id ?? lastStation));
      const step = p.cmd === "next-station" ? 1 : -1;
      const s = all[at < 0 ? (step > 0 ? 0 : all.length - 1) : (at + step + all.length) % all.length];
      await player.playStation(s);
      return { ok: true, say: `Playing ${s.name}` };
    }
    // What was played last, again: a station; a song, and on through its album.
    if (p.cmd === "play-last") {
      const last = lastFile ? JSON.parse(await Deno.readTextFile(lastFile).catch(() => "{}")) : {};
      if (last.station) {
        const s = library.stations().find((x) => x.id === last.station.id);
        if (!s) return { ok: false, error: `${last.station.name} isn't in the stations any more` };
        await player.playStation(s);
        return { ok: true, say: `Playing ${s.name}` };
      }
      const song = last.song && songsByPath().get(last.song.path);
      if (!song) return { ok: false, error: last.song ? `${last.song.title} isn't in the music folders any more` : "Nothing's been played yet" };
      const inOrder = (a, b) => (a.disc ?? 1) - (b.disc ?? 1) || (a.track ?? 1e6) - (b.track ?? 1e6);
      const album = song.album ? library.songs().filter((x) => x.album === song.album && (x.albumArtist || x.artist) === (song.albumArtist || song.artist)).sort(inOrder) : [song];
      await player.playList(album, Math.max(0, album.findIndex((x) => x.path === song.path)));
      return { ok: true, say: `Playing ${song.title || basename(song.path)}` };
    }
    // What an engine before this one was playing (its handOver(), below: a restart's), played on.
    if (p.cmd === "take-over") return player.at >= 0 ? { ok: false, error: "this one's playing already" } : { ok: await player.take(p.state ?? {}) };
    if (p.cmd === "play" && player.at < 0 && p["else-station"]) return fromCommandLine({ station: p["else-station"] }); // nothing to resume: that station
    if (p.cmd === "play" && player.at < 0) { // nothing yet: everything, by artist and album
      const all = library.songs().sort((a, b) => (a.albumArtist || a.artist || "").localeCompare(b.albumArtist || b.artist || "") || (a.album ?? "").localeCompare(b.album ?? "") || (a.track ?? 0) - (b.track ?? 0));
      if (!all.length) return { ok: false, error: "No songs: mark a music folder first (its Properties in phil)" };
      await player.playList(all, 0);
      return { ok: true, say: said() };
    }
    if (p.cmd) {
      const done = await command({ cmd: p.cmd, ...p });
      if (done === false) return { ok: false, error: player.at < 0 ? "Nothing playing" : `Can't ${p.cmd} now` };
    }
    return { ok: true, say: said() };
  }

  return {
    // The engine going (a restart, or retired by an install, its last window closed): what's playing,
    // for the next engine (take-over, above), stopped here. (main.js hands it on.)
    handOver: () => player.handOver(),
    // `musicview play`... (the control socket: launch.js).
    async control(message) {
      if (!message.player) return { ok: false };
      try {
        return await fromCommandLine(message.player);
      } catch (err) {
        return { ok: false, error: err.message };
      }
    },
    async handle(req, url) {
      const path = url.searchParams.get("path");
      switch (`${req.method} ${url.pathname}`) {
        case "GET /api/library":
          if (!scanning && Date.now() - lastScan > SCAN_EVERY_MS) rescan();
          return json({ songs: library.songs(), roots: await roots(), scanning });
        case "POST /api/scan":
          rescan();
          return json({ ok: true });
        case "GET /api/events": {
          let me;
          const body = new ReadableStream({
            start: (c) => {
            listeners.add(me = c);
            c.enqueue(new TextEncoder().encode(`event: player\ndata: ${JSON.stringify(player.state())}\n\n`)); // (where it is now)
          },
            cancel: () => void listeners.delete(me),
          });
          return new Response(body, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
        }
        case "GET /api/file":
        case "HEAD /api/file":
          return serveFile(req, absolute(path));
        case "GET /api/cover": {
          const file = await coverFile(absolute(path), coversDir).catch(() => null);
          return file ? serveFile(req, file, { "cache-control": "private, max-age=86400" }) : text(404, "No cover art");
        }
        case "GET /api/stations":
          return json(library.stations());
        case "POST /api/stations": {
          const s = station(await req.json(), `user:${crypto.randomUUID()}`);
          library.putStation(s);
          return json(s);
        }
        case "PUT /api/stations": {
          const body = await req.json();
          const was = library.station(String(body.id ?? ""));
          if (!was) throw httpError(404, "No such station");
          const s = station({ ...was, ...body }, was.id);
          library.putStation(s);
          return json(s);
        }
        case "DELETE /api/stations":
          library.removeStation(url.searchParams.get("id") ?? "");
          return json({ ok: true });
        case "POST /api/stations/somafm": {
          const known = new Set(library.stations().map((s) => s.id));
          const all = await somafmStations();
          for (const s of all) library.putStation(s);
          library.set("somafm", String(Date.now()));
          return json({ added: all.filter((s) => !known.has(s.id)).length, stations: library.stations() });
        }
        case "GET /api/radio/stream":
          try {
            return await stream(stationOf(url), req);
          } catch (err) {
            throw httpError(502, err.message);
          }
        case "GET /api/radio/now":
          return json(await nowPlaying(stationOf(url)));
        case "GET /api/radio/logo": {
          const l = await logo(stationOf(url), logosDir).catch(() => null);
          return l ? new Response(l.bytes, { headers: { "content-type": l.type, "cache-control": "private, max-age=86400" } }) : text(404, "No logo");
        }
        case "GET /api/player":
          return json(player.state());
        case "POST /api/player": {
          const b = await req.json();
          try {
            await command(b);
          } catch (err) {
            throw httpError(502, err.message);
          }
          return json(player.state());
        }
        case "GET /api/view":
          return json(JSON.parse(library.get("view") ?? "{}"));
        case "PUT /api/view":
          library.set("view", JSON.stringify(await req.json()));
          return json({ ok: true });
        case "POST /api/show": { // a phil window, through the engine
          const song = absolute((await req.json()).path);
          const answer = controlSocket ? await ask(controlSocket, { open: { app: "phil", dir: dirname(song), select: [song] } }).catch(() => null) : null;
          if (!answer?.ok) throw httpError(503, "Couldn't open a phil window");
          return json({ ok: true });
        }
      }
      return null;
    },
  };
}

function absolute(path) {
  if (!path?.startsWith("/")) throw httpError(400, "absolute path required");
  return path;
}
