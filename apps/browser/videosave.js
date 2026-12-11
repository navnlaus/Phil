// Videos saved that a plain download can't save: a stream (HLS: its playlist's pieces, put
// together by ffmpeg into one file, as it is: no re-encoding), or whatever plays on a page
// (yt-dlp: YouTube's and some 1800 sites', the page's address given; with the browser's
// cookies, a logged-in page's too). Each a job, its progress told as it goes (onChange),
// stopped by stop(); saved in ~/Downloads (a .part file till it's done).
import { join } from "@std/path";

const home = () => Deno.env.get("HOME") ?? "/";

let jobs = 0;

/** Whether `cmd` is there to run. */
export async function have(cmd) {
  try {
    return (await new Deno.Command(cmd, { args: [cmd.startsWith("ff") ? "-version" : "--version"], stdout: "null", stderr: "null" }).output()).success; // (ffmpeg's: -version)
  } catch {
    return false;
  }
}

function job(kind, name, told) {
  // (A change that can't be told (the database gone a moment): said, the job going on; thrown
  // from where it's told, a program's end unseen, it'd be the engine's.)
  const onChange = (j) => {
    try {
      told(j);
    } catch (err) {
      console.error(`browser: a video saved (${j.name}): ${err.message}`);
    }
  };
  return { id: `${kind}-${Date.now()}-${++jobs}`, name, path: "", url: "", received: 0, total: 0, speed: 0, state: "started", started: Date.now(), child: null, onChange };
}

// `name` in `dir`, or "name (2).ext"... if it's there.
async function unique(dir, name) {
  const dot = name.lastIndexOf(".");
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  for (let n = 1; ; n++) {
    const p = join(dir, n === 1 ? name : `${stem} (${n})${ext}`);
    if (!(await Deno.stat(p).then(() => true, () => false))) return p;
  }
}

const safeName = (s) => String(s || "video").replace(/[/\0\\:*?"<>|]/g, "_").replace(/\s+/g, " ").trim().slice(0, 150) || "video";

/** A stream (HLS, or any address ffmpeg reads) saved as one MP4: its pieces put together, not re-encoded. */
export async function saveStream(url, { title = "", referrer = "", userAgent = "", onChange }) {
  if (!/^https?:\/\//i.test(url)) throw new Error("an http(s) address, please");
  const dir = join(home(), "Downloads");
  await Deno.mkdir(dir, { recursive: true });
  const j = job("stream", `${safeName(title || new URL(url).pathname.split("/").pop()?.replace(/\.\w+$/, ""))}.mp4`, onChange);
  j.url = url;
  j.path = await unique(dir, j.name);
  j.name = j.path.split("/").pop();
  const headers = [userAgent && ["-user_agent", userAgent], referrer && ["-headers", `Referer: ${referrer}\r\n`]].filter(Boolean).flat();
  // Its length first (for the progress), then it saved.
  const probe = await new Deno.Command("ffprobe", { args: ["-v", "error", ...headers, "-show_entries", "format=duration", "-of", "csv=p=0", url], stdout: "piped", stderr: "null", signal: AbortSignal.timeout(20_000) }).output().catch(() => null); // (a server that never answers: no length, not no answer here either)
  const duration = Number(new TextDecoder().decode(probe?.stdout ?? new Uint8Array()).trim()) || 0;
  const part = `${j.path}.part`;
  j.child = new Deno.Command("ffmpeg", {
    args: ["-hide_banner", "-nostdin", "-loglevel", "error", ...headers, "-i", url, "-map", "0:v?", "-map", "0:a?", "-c", "copy", "-bsf:a", "aac_adtstoasc", "-f", "mp4", "-movflags", "+faststart", "-progress", "pipe:1", "-y", part],
    stdin: "null", stdout: "piped", stderr: "piped",
  }).spawn();
  j.onChange(j);
  (async () => {
    let last = 0, lastBytes = 0, lastAt = Date.now();
    for await (const chunk of j.child.stdout.pipeThrough(new TextDecoderStream())) {
      const time = /out_time_us=(\d+)/.exec(chunk)?.[1], size = /total_size=(\d+)/.exec(chunk)?.[1];
      if (size) {
        j.received = Number(size);
        const now = Date.now();
        if (now - lastAt >= 1000) j.speed = Math.round(((j.received - lastBytes) * 1000) / (now - lastAt)), (lastBytes = j.received), (lastAt = now);
      }
      // (Its size to be: as far as it's come, by the time it's come to.)
      if (time && duration) j.total = Math.round(j.received / Math.max(0.01, Number(time) / 1e6 / duration));
      if (j.state !== "canceled") j.state = "progress"; // (its last lines after it was stopped: stopped still, not "failed")
      if (Date.now() - last > 250) (last = Date.now()), j.onChange(j);
    }
  })().catch(() => {});
  const err = new Response(j.child.stderr).text();
  j.child.status.then(async (status) => {
    if (j.state === "canceled") return void await Deno.remove(part).catch(() => {});
    if (status.success) {
      await Deno.rename(part, j.path);
      j.state = "complete";
      j.total = j.received = (await Deno.stat(j.path)).size;
    } else {
      await Deno.remove(part).catch(() => {});
      j.state = "interrupted";
      j.error = (await err).trim().split("\n").pop() || "ffmpeg failed";
    }
    j.onChange(j);
  }).catch((err) => console.error(`browser: a video saved (${j.name}): ${err.message}`));
  return j;
}

/** What plays on the page at `page` saved by yt-dlp (its best video and sound, in one file). A
 * stream's address too (an HLS playlist: its best quality; its pieces whatever they're named, some
 * disguised as images): asked for as the page's player asks (`referrer`: the frame it played in;
 * `userAgent`, `languages`: the browser's), the file named `title`. */
export async function saveWithYtdlp(page, { cookies = null, referrer = "", userAgent = "", languages = "", title = "", onChange }) {
  if (!/^https?:\/\//i.test(page)) throw new Error("an http(s) address, please");
  const dir = join(home(), "Downloads");
  await Deno.mkdir(dir, { recursive: true });
  const j = job("ytdlp", page, onChange);
  j.url = page;
  // (Its file's name, told as it starts too: the row's, and what's looked for to clear away if it's stopped.)
  const named = title ? `${safeName(title).replace(/%/g, "%%")}.%(ext)s` : "%(title).150B [%(id)s].%(ext)s";
  const args = [
    "--newline", "--no-colors", "--no-playlist", "--no-mtime", "-P", dir, "-o", named,
    ...(referrer ? ["--referer", referrer] : []),
    ...(userAgent ? ["--user-agent", userAgent] : []),
    // (Some servers refuse a request without the languages a browser asks for: a bot's.)
    ...(languages ? ["--add-header", `Accept-Language:${languages}`] : []),
    ...(title ? ["--merge-output-format", "mp4"] : []),
    "--progress-template", "download:PROGRESS %(progress.downloaded_bytes)s %(progress.total_bytes)s %(progress.total_bytes_estimate)s %(progress.speed)s",
    "--print", `before_dl:NAME ${named}`, "--print", "after_move:PATH %(filepath)s",
    ...(cookies ? ["--cookies-from-browser", `chromium:${cookies}`] : []),
    page,
  ];
  j.child = new Deno.Command("yt-dlp", { args, stdin: "null", stdout: "piped", stderr: "piped" }).spawn();
  j.onChange(j);
  // (Its video and sound come one after the other: their bytes added up.)
  let done = 0, part = 0, last = 0;
  (async () => {
    let rest = ""; // (a line come in two pieces: whole, then: its PATH lost was "yt-dlp failed")
    for await (const chunk of j.child.stdout.pipeThrough(new TextDecoderStream())) {
      const lines = (rest + chunk).split("\n");
      rest = lines.pop();
      for (const line of lines) {
        let m;
        if ((m = /^NAME (.+)$/.exec(line))) j.name = m[1];
        else if ((m = /^PATH (.+)$/.exec(line))) j.path = m[1];
        else if ((m = /^PROGRESS (\S+) (\S+) (\S+) (\S+)/.exec(line))) {
          const got = Number(m[1]) || 0, total = Number(m[2]) || Number(m[3]) || 0;
          if (got < part) done += part; // (the next part: the sound after the video)
          part = got;
          j.received = done + got;
          j.total = Math.max(j.total, done + total);
          j.speed = Number(m[4]) || 0;
          if (j.state !== "canceled") j.state = "progress";
          if (Date.now() - last > 250) (last = Date.now()), j.onChange(j);
        }
      }
    }
  })().catch(() => {});
  const err = new Response(j.child.stderr).text();
  j.child.status.then(async (status) => {
    if (j.state === "canceled") {
      // (What it had written: its .part files, the video's and the sound's.)
      const stem = j.name.replace(/\.\w+$/, "");
      for await (const e of Deno.readDir(dir)) if (e.name.startsWith(stem) && /\.part$|\.ytdl$/.test(e.name)) await Deno.remove(join(dir, e.name)).catch(() => {});
      return;
    }
    if (status.success && j.path) {
      j.state = "complete";
      j.name = j.path.split("/").pop();
      j.total = j.received = (await Deno.stat(j.path).catch(() => ({ size: j.received }))).size;
    } else {
      j.state = "interrupted";
      j.error = (await err).trim().split("\n").filter((l) => /ERROR/.test(l)).pop()?.replace(/^ERROR:\s*/, "") || "yt-dlp failed";
    }
    j.onChange(j);
  }).catch((err) => console.error(`browser: a video saved (${j.name}): ${err.message}`));
  return j;
}

/** A job stopped: its program ended, what it had written gone. */
export function stop(j) {
  if (!j?.child || ["complete", "interrupted", "canceled"].includes(j.state)) return;
  j.state = "canceled";
  try {
    j.child.kill("SIGTERM");
  } catch { /* gone */ }
  j.onChange(j);
}
