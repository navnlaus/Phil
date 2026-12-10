// The engine's own settings, in phil's settings file (~/.config/phil/settings.json, beside the file
// manager's): read as salir's started, so they take effect from the next start (a restart).
//   sharedTextures  pages' frames shared on the GPU (on unless false)
//   webgpu          WebGPU in pages, on the GPU (Chromium's enable-unsafe-webgpu, ignore-gpu-blocklist:
//                   its software one, SwiftShader, otherwise; not enable-features=Vulkan: pages black)
//   chromiumFlags   Chromium's switches, as SALIR_CHROMIUM_FLAGS takes them ("name=value name")
import { dirname, join } from "@std/path";

export const ENGINE_KEYS = ["log", "sharedTextures", "webgpu", "chromiumFlags"];

const file = () => join(Deno.env.get("XDG_CONFIG_HOME") || join(Deno.env.get("HOME") ?? "/", ".config"), "phil", "settings.json");

async function readAll() {
  try {
    return JSON.parse(await Deno.readTextFile(file()));
  } catch {
    return {};
  }
}

/** {sharedTextures, webgpu, chromiumFlags}, as they're set (defaults for those that aren't). */
export async function engineSettings() {
  const s = await readAll();
  return { sharedTextures: s.sharedTextures !== false, webgpu: s.webgpu === true, chromiumFlags: typeof s.chromiumFlags === "string" ? s.chromiumFlags : "" };
}

/** `changes` (of the above) saved; the file's other settings kept as they are. */
export async function setEngineSettings(changes) {
  const all = await readAll();
  if ("sharedTextures" in changes) all.sharedTextures = changes.sharedTextures !== false;
  if ("webgpu" in changes) all.webgpu = changes.webgpu === true;
  if ("chromiumFlags" in changes) all.chromiumFlags = String(changes.chromiumFlags ?? "").trim().replace(/\s+/g, " ");
  const path = file();
  await Deno.mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${crypto.randomUUID().slice(0, 8)}.tmp`;
  await Deno.writeTextFile(tmp, JSON.stringify(all, null, 2) + "\n");
  await Deno.rename(tmp, path); // (atomic: the file manager's watcher, other phils)
  return engineSettings();
}

/** SALIR_CHROMIUM_FLAGS for salir: the environment's, then the settings'. */
export function chromiumFlags({ webgpu, chromiumFlags }) {
  const flags = [Deno.env.get("SALIR_CHROMIUM_FLAGS") ?? "", webgpu ? "enable-unsafe-webgpu ignore-gpu-blocklist" : "", chromiumFlags];
  return flags.map((f) => f.trim()).filter(Boolean).join(" ");
}
