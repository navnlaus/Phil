// The playlist: YouTube videos middle-clicked (store.js keeps them, by the day they're added),
// what's known of each found out as it's added: its title and channel at once (YouTube's oEmbed),
// then its length, views and when it was published (yt-dlp, if it's here).

/** A YouTube video's id, if `url` is one's page (watch?v=, youtu.be/, shorts/, live/, embed/). */
export function youtubeVideo(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const host = u.hostname.replace(/^(www|m|music)\./, "");
  const id = (s) => (/^[\w-]{11}$/.test(s ?? "") ? s : null);
  if (host === "youtu.be") return id(u.pathname.slice(1));
  if (host !== "youtube.com" && host !== "youtube-nocookie.com") return null;
  if (u.pathname === "/watch") return id(u.searchParams.get("v"));
  const m = /^\/(shorts|live|embed|v)\/([^/?#]+)/.exec(u.pathname);
  return m ? id(m[2]) : null;
}

/** Today, here: "2026-11-26". */
export function today(at = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${at.getFullYear()}-${p(at.getMonth() + 1)}-${p(at.getDate())}`;
}

/** Its title and channel (oEmbed: quick). */
export async function quickInfo(video) {
  const res = await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(`https://www.youtube.com/watch?v=${video}`)}`, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) return {};
  const o = await res.json();
  return { title: o.title, channel: o.author_name, channel_url: o.author_url };
}

/** Its length (s), views, when it was published ("YYYYMMDD"), title, channel (yt-dlp: some seconds). */
export async function fullInfo(video) {
  const out = await new Deno.Command("yt-dlp", {
    args: ["--dump-single-json", "--skip-download", "--no-playlist", "--no-warnings", "--", `https://www.youtube.com/watch?v=${video}`],
    stdout: "piped", stderr: "null", stdin: "null",
  }).output();
  if (!out.success) return {};
  const j = JSON.parse(new TextDecoder().decode(out.stdout));
  return {
    title: j.title, channel: j.channel ?? j.uploader, channel_url: j.channel_url ?? j.uploader_url,
    duration: Number.isFinite(j.duration) ? Math.round(j.duration) : null,
    views: Number.isFinite(j.view_count) ? j.view_count : null,
    published: j.upload_date ?? null,
  };
}
