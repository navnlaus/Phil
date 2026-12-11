// Web notifications (salir's: its notify.rs), on the desktop: Omarchy's notifications, or whatever
// takes org.freedesktop.Notifications, by notify-send. Each kept till it's closed: clicked (its
// "default" action: onClick), or gone (dismissed, timed out: onClose); a page's close() closes it
// (gdbus: CloseNotification). One with a tag another of its site's has takes its place.

import { join } from "@std/path";
import { hyprJson } from "./hyprland.js";

export function createNotifier({ cacheDir }) {
  const shown = new Map(); // a page's id -> {desktop (its id there), key}
  const byTag = new Map(); // origin + tag -> the desktop's id

  // (The icons kept: those not used for a month gone, as it starts: none ever was.)
  (async () => {
    const dir = join(cacheDir, "notification-icons");
    for await (const e of Deno.readDir(dir)) {
      const st = await Deno.stat(join(dir, e.name)).catch(() => null);
      if (st?.isFile && Date.now() - (st.mtime?.getTime() ?? Date.now()) > 30 * 86_400_000) await Deno.remove(join(dir, e.name)).catch(() => {});
    }
  })().catch(() => {}); // (no folder yet)

  // Whether the desktop's notifications read their text as markup (<b>, <a>, <img>: "body-markup"
  // among what it can do): a page's text is text, written so they show it as it is. Asked once.
  let markup = null;
  const bodyMarkup = () => (markup ??= new Deno.Command("gdbus", {
    args: ["call", "--session", "--dest", "org.freedesktop.Notifications", "--object-path", "/org/freedesktop/Notifications", "--method", "org.freedesktop.Notifications.GetCapabilities"],
    stdin: "null", stdout: "piped", stderr: "null",
  }).output().then((out) => new TextDecoder().decode(out.stdout).includes("'body-markup'"), () => false));

  // Its icon, fetched to a file (notify-send takes a path), kept a while in the cache.
  async function iconFile(url) {
    if (!/^https?:\/\//.test(url ?? "")) return null;
    const bytes = new TextEncoder().encode(url);
    const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].slice(0, 12).map((b) => b.toString(16).padStart(2, "0")).join("");
    const file = join(cacheDir, "notification-icons", hash);
    try {
      await Deno.stat(file);
      await Deno.utime(file, new Date(), new Date()).catch(() => {}); // (used: kept another month)
      return file;
    } catch { /* fetched now */ }
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) }).catch(() => null);
    if (!res?.ok || !/^image\//.test(res.headers.get("content-type") ?? "image/")) return null;
    await Deno.mkdir(join(cacheDir, "notification-icons"), { recursive: true });
    await Deno.writeFile(file, new Uint8Array(await res.arrayBuffer()));
    return file;
  }

  return {
    /** `n`: {id, origin, title, body, icon, tag, requireInteraction}; onClick(), onClose() once it's gone. */
    async show(n, { onClick, onClose }) {
      let host = "";
      try {
        host = new URL(n.origin).host;
      } catch { /* (an opaque origin) */ }
      const key = n.tag ? `${n.origin}\n${n.tag}` : null;
      const icon = await iconFile(n.icon).catch(() => null);
      const body = String(n.body ?? "");
      const text = (await bodyMarkup()) ? body.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]) : body;
      const args = ["--app-name", host || "Browser", "--print-id", "--action", "default=Open",
        ...(icon ? ["--icon", icon] : []),
        ...(key && byTag.has(key) ? ["--replace-id", String(byTag.get(key))] : []),
        ...(n.requireInteraction ? ["--urgency", "critical"] : []),
        "--", String(n.title || host), text];
      let child;
      try {
        child = new Deno.Command("notify-send", { args, stdin: "null", stdout: "piped", stderr: "null" }).spawn();
      } catch {
        return onClose(); // (no notify-send)
      }
      // Its output: the desktop's id, then the action chosen (if one is).
      let out = "", clicked = false;
      const decoder = new TextDecoder();
      for await (const chunk of child.stdout) {
        out += decoder.decode(chunk, { stream: true });
        const lines = out.split("\n");
        const id = Number(lines[0]);
        if (lines.length > 1 && Number.isFinite(id) && !shown.has(n.id)) {
          shown.set(n.id, { desktop: id, key });
          if (key) byTag.set(key, id);
        }
        if (lines.slice(1).some((l) => l.trim() === "default")) clicked = true;
      }
      await child.status;
      const s = shown.get(n.id);
      shown.delete(n.id);
      if (s?.key && byTag.get(s.key) === s.desktop) byTag.delete(s.key);
      if (clicked) onClick();
      onClose();
    },

    /** A page's notification closed by it. */
    close(id) {
      const s = shown.get(id);
      if (!s) return;
      new Deno.Command("gdbus", {
        args: ["call", "--session", "--dest", "org.freedesktop.Notifications", "--object-path", "/org/freedesktop/Notifications", "--method", "org.freedesktop.Notifications.CloseNotification", String(s.desktop)],
        stdin: "null", stdout: "null", stderr: "null",
      }).spawn();
    },
  };
}

/** The window under the pointer (Hyprland's, on a workspace shown; the topmost: the one used
 *  last): {title, address, class, x, y} (the pointer in it, logical pixels), or null. */
export async function windowAtPointer() {
  // (Hyprland's socket, not three processes: asked ten times a second as a tab's dragged over the windows.)
  const [clients, cursor, monitors] = await Promise.all([hyprJson("clients"), hyprJson("cursorpos"), hyprJson("monitors")]);
  if (!Array.isArray(clients) || !cursor || !Array.isArray(monitors)) return null;
  const shown = new Set(monitors.flatMap((m) => [m.activeWorkspace?.id, m.specialWorkspace?.id]).filter((id) => id));
  const under = clients
    .filter((c) => c.mapped !== false && !c.hidden && shown.has(c.workspace?.id) && c.class !== "phil-tab-drag") // (not a dragged tab's own, always under it)
    .filter((c) => cursor.x >= c.at[0] && cursor.y >= c.at[1] && cursor.x < c.at[0] + c.size[0] && cursor.y < c.at[1] + c.size[1]);
  under.sort((a, b) => (b.floating - a.floating) || (a.focusHistoryID - b.focusHistoryID));
  const c = under[0];
  return c ? { title: c.title, address: c.address, class: c.class, x: cursor.x - c.at[0], y: cursor.y - c.at[1] } : null;
}

/** The window at `address` (Hyprland's) brought forward, focused. */
export async function focusWindow(address) {
  await new Deno.Command("hyprctl", { args: ["dispatch", "focuswindow", `address:${address}`], stdin: "null", stdout: "null", stderr: "null" }).output().catch(() => {});
}

export async function raiseWindow(title) {
  const out = await new Deno.Command("hyprctl", { args: ["clients", "-j"], stdin: "null", stdout: "piped", stderr: "null" }).output().catch(() => null);
  if (!out?.success) return;
  const win = JSON.parse(new TextDecoder().decode(out.stdout)).find((c) => c.title === title);
  if (win) await new Deno.Command("hyprctl", { args: ["dispatch", "focuswindow", `address:${win.address}`], stdin: "null", stdout: "null", stderr: "null" }).output();
}
