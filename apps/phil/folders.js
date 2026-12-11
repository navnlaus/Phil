import { extname, join } from "@std/path";

const PREVIEWS = 4;
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/**
 * What a folder holds, for its tile in the parent folder: how many files and
 * folders, the files' total size, and previews of its first four files in the
 * view's sort order that have one (image and video thumbnails, text). Saved
 * with the folder's modification time and that sort order; when either has
 * changed, the summary is out of date and the page asks for a new one (see
 * `summarize` in server.js).
 *
 * Stored next to the thumbnails they point at, <thumbs>/folders/<hash>.json,
 * so clearing the thumbnail cache clears these too. Without a directory
 * (incognito) they are kept in memory for the session only.
 */
export class FolderSummaries {
  constructor(dir) {
    this.dir = dir;
    this.memory = new Map(); // path -> summary, when there's no dir
  }

  async file(path) {
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(path)));
    return join(this.dir, Array.from(hash.subarray(0, 16), (b) => b.toString(16).padStart(2, "0")).join("") + ".json");
  }

  /** The summary saved for `path`, or null (also one made before subfolders lent previews, that could use theirs). */
  async get(path) {
    let summary = null;
    if (!this.dir) summary = this.memory.get(path) ?? null;
    else {
      try {
        summary = JSON.parse(await Deno.readTextFile(await this.file(path)));
      } catch {
        return null;
      }
    }
    if (summary && !summary.deep && summary.dirs > 0 && summary.previews.length < PREVIEWS) return null;
    return summary;
  }

  /** A folder deleted: its summary goes. */
  async forget(path) {
    this.memory.delete(path);
    if (this.dir) await Deno.remove(await this.file(path)).catch(() => {});
  }

  async save(path, summary) {
    if (!this.dir) return void this.memory.set(path, summary);
    const file = await this.file(path);
    await Deno.mkdir(this.dir, { recursive: true });
    const tmp = `${file}.${crypto.randomUUID().slice(0, 8)}.tmp`;
    await Deno.writeTextFile(tmp, JSON.stringify(summary));
    await Deno.rename(tmp, file); // atomic: another phil may be reading it
  }

  /** A folder was renamed: its summary goes with it. */
  async moved(from, to) {
    const summary = await this.get(from);
    if (summary) await this.save(to, summary);
  }
}

/**
 * A summary of a folder's `entries` (read at `mtime`), with previews of its
 * first files in `sort` order that have one. `previewOf(entry)` resolves to
 * {url} (an image or video thumbnail) or {text} (see texthead.js), false when
 * the file has none (binary, can't be thumbnailed; the next file is tried), or
 * null when a thumbnail doesn't exist yet: then `complete` is false and the page
 * asks again later.
 */
export async function makeSummary({ entries, mtime, sort, previewOf, subfolderPreviewOf = null }) {
  const files = entries.filter((e) => e.kind !== "dir");
  const candidates = firstFiles(files, sort, 12);
  const previews = [];
  let complete = true, next = 0;
  // A few at a time, in order, until there are enough or a dozen were tried.
  while (previews.length < PREVIEWS && next < Math.min(candidates.length, 12)) {
    const batch = candidates.slice(next, next + PREVIEWS - previews.length);
    next += batch.length;
    for (const preview of await Promise.all(batch.map(previewOf))) {
      if (preview === null) complete = false;
      else if (preview) previews.push(preview);
    }
  }
  // Too few files to show (a folder of folders: films, each in its own): the
  // first subfolders' first previews.
  if (previews.length < PREVIEWS && subfolderPreviewOf) {
    const subfolders = entries.filter((e) => e.kind === "dir" && !e.name.startsWith(".")).sort((a, b) => collator.compare(a.name, b.name));
    for (let i = 0; i < Math.min(subfolders.length, 8) && previews.length < PREVIEWS; i++) {
      const preview = await subfolderPreviewOf(subfolders[i]);
      if (preview === null) complete = false;
      else if (preview) previews.push(preview);
    }
  }
  return {
    mtime,
    sort,
    files: files.length,
    dirs: entries.length - files.length,
    size: files.reduce((sum, e) => sum + e.size, 0),
    previews: previews.slice(0, PREVIEWS),
    complete,
    deep: !!subfolderPreviewOf, // its subfolders were looked into too
  };
}

// The first `n` files as the page would list them (see sortEntries in ui/app.js), hidden ones
// left out. Picked in one pass: not all of them sorted (a folder of 100,000, at every listing)
// for the dozen looked at.
function firstFiles(files, sort, n) {
  const ext = (e) => extname(e.name).toLowerCase();
  const by = {
    name: (a, b) => collator.compare(a.name, b.name),
    mtime: (a, b) => b.mtime - a.mtime,
    size: (a, b) => b.size - a.size,
    kind: (a, b) => collator.compare(a.kind, b.kind) || collator.compare(ext(a), ext(b)),
  }[sort] ?? (() => 0);
  const before = (a, b) => (by(a, b) || collator.compare(a.name, b.name)) < 0;
  const first = [];
  for (const file of files) {
    if (file.name.startsWith(".") || (first.length === n && !before(file, first[n - 1]))) continue;
    let i = first.length;
    while (i > 0 && before(file, first[i - 1])) i--;
    first.splice(i, 0, file);
    if (first.length > n) first.pop();
  }
  return first;
}
