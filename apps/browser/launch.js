// browser's command line and window URL (engine/apps.js).
import { resolve, toFileUrl } from "@std/path";
import { socketPath } from "../../engine/instance.js";

// (Not "browser": tools matching windows by a word would take Brave's "brave-browser" for it.)
export const appId = "phil-browser";
// Its windows hold web views (salir's "web" embeds: the pages, under the browser's own): composited ones.
export const embeds = true;

const HELP = `browser — a web browser

Usage: browser [--private] [--incognito] [address...]

Tabs, bookmarks (and a bar of them), history, downloads, find in page, zoom,
print (to a PDF), private windows (--private: nothing kept, its cookies gone
with it), DuckDuckGo to search (or another: the menu's Settings), ads and
trackers' requests refused (a hosts list, fetched once a week). Your history
and bookmarks are kept in ~/.local/share/phil/browser.duckdb; Brave's can be
taken in (the menu: Import from Brave). An address given opens in a new tab of
the browser window last used (a new window if there's none). Runs on
phil-engine, like phil; see \`phil-engine --help\` for the engine options
(--browser, --standalone, --quit, --retire). --incognito: an engine of its
own, every window private.

Keys: Ctrl+T a new tab, Ctrl+W closes it, Ctrl+Shift+T opens the last closed
again, Ctrl+Tab / Ctrl+Shift+Tab (Ctrl+PgDn / PgUp) the next / the one before,
Alt+1…9 one by its place; Ctrl+L (Alt+D, F6) the address, Ctrl+K a search;
Alt+← / Alt+→ back / forward, F5 (Ctrl+R) reloads, Ctrl+F5 (Ctrl+Shift+R)
without the cache; Ctrl+F finds, F3 / Shift+F3 the next / the one before;
Ctrl+D bookmarks the page, Ctrl+Shift+B the bookmarks bar, Ctrl+Shift+O the
bookmarks, Ctrl+H history, Ctrl+J downloads; Ctrl+ / Ctrl− / Ctrl+0 zoom;
Ctrl+P prints, Ctrl+S saves the page; Ctrl+N a new window, Ctrl+Shift+N a
private one; F11 fullscreen; F12 the developer tools; Ctrl+U the page's source.
`;

export function parse(args, { cwd = Deno.cwd() } = {}) {
  if (args.some((a) => a === "-h" || a === "--help")) return { help: HELP };
  const incognito = args.includes("--incognito") || Deno.env.get("PHIL_INCOGNITO") === "1";
  const priv = args.includes("--private");
  // (--session=ID: a window opened to take a session kept back, server.js's restore.)
  const session = args.find((a) => a.startsWith("--session="))?.slice("--session=".length) ?? null;
  const unknown = args.find((a) => a.startsWith("-") && a !== "--incognito" && a !== "--private" && !a.startsWith("--session="));
  if (unknown) throw new Error(`Unknown option ${unknown}`);
  // (A file given as its path: its file:// address.)
  const urls = args.filter((a) => !a.startsWith("-")).map((a) => {
    if (/^[a-z][a-z0-9+.-]*:/i.test(a)) return a;
    try {
      if (Deno.statSync(resolve(cwd, a)).isFile) return toFileUrl(resolve(cwd, a)).href;
    } catch { /* not a file: an address */ }
    return a;
  });
  const profile = incognito ? { incognito: true } : undefined;
  return {
    open: { urls, private: priv, session },
    profile,
    // A running browser takes the addresses as new tabs (its server: control); none, a window.
    send: urls.length && !priv ? { socket: socketPath(profile ?? {}), message: { to: "browser", open: urls } } : undefined,
  };
}

export function windowUrl(base, { urls = [], private: priv = false, session = null } = {}) {
  for (const u of urls) base.searchParams.append("url", u);
  if (session) base.searchParams.set("session", session);
  if (priv) base.searchParams.set("private", "1");
  return base;
}
