// Process notes: what a process is, said by the process itself, for whoever lists processes (the
// browser's System load page: apps/browser/load.js). One file a process, $XDG_RUNTIME_DIR/
// process-notes/<pid>.json: {pid, start, by, title, text, ...}, `start` the process's start as
// /proc/<pid>/stat has it (its 22nd field, clock ticks since boot): a reader takes a note only if
// the process at that pid started then, so a note left behind by a process gone describes no
// other given its pid. salir's processes note themselves the same way (salir's src/notes.rs).

import { join } from "@std/path";

let leaving = false;

/** This process noted: `title`, `text` (and `extra`'s fields). Best effort: nothing if it can't. */
export async function noteSelf(title, text, extra = {}) {
  try {
    const runtime = Deno.env.get("XDG_RUNTIME_DIR");
    if (!runtime) return;
    // (Its start: read by cat, /proc being out of this engine's reach itself.)
    const out = await new Deno.Command("cat", { args: [`/proc/${Deno.pid}/stat`], stdin: "null", stdout: "piped", stderr: "null" }).output();
    const stat = new TextDecoder().decode(out.stdout);
    const start = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]);
    if (!Number.isFinite(start)) return;
    const dir = join(runtime, "process-notes");
    await Deno.mkdir(dir, { recursive: true });
    const tmp = join(dir, `.${Deno.pid}.json.tmp`);
    await Deno.writeTextFile(tmp, JSON.stringify({ pid: Deno.pid, start, by: "phil", title, text, ...extra }));
    await Deno.rename(tmp, join(dir, `${Deno.pid}.json`));
    // (Taken away as it ends: a note for each process there's been stayed till logout.)
    if (!leaving) {
      leaving = true;
      addEventListener("unload", () => {
        try {
          Deno.removeSync(join(dir, `${Deno.pid}.json`));
        } catch { /* gone */ }
      });
    }
  } catch { /* not noted */ }
}
