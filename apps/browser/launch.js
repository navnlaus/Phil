// browser's command line and window URL (engine/apps.js).
import { resolve, toFileUrl } from "@std/path";
import { ask, socketPath } from "../../engine/instance.js";
import { braveCookies } from "./brave.js";

// (Not "browser": tools matching windows by a word would take Brave's "brave-browser" for it.)
export const appId = "phil-browser";
// Its windows hold web views (salir's "web" embeds: the pages, under the browser's own): composited ones.
export const embeds = true;

const HELP = `browser — a web browser

Usage: browser [--private] [--incognito] [address...]
       browser --brave-cookies SITE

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

--brave-cookies SITE: Brave's cookies for a site ("4chan.org": its own and its
subdomains'), copied into this browser's (its logins there, the site's trust in
you): read from Brave's (decrypted with its key from the keyring), the
unexpired ones, given to the browser running (a window of it open).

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
  const bc = args.findIndex((a) => a === "--brave-cookies" || a.startsWith("--brave-cookies="));
  if (bc >= 0) {
    const site = args[bc].includes("=") ? args[bc].split("=")[1] : args[bc + 1];
    if (!site) throw new Error("--brave-cookies wants a site: 4chan.org");
    const incognito = args.includes("--incognito") || Deno.env.get("PHIL_INCOGNITO") === "1";
    return { run: () => copyBraveCookies(site, socketPath(incognito ? { incognito: true } : {})) };
  }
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

// Brave's cookies for `site` into the running browser's (its server's control: a window's page
// gives them to it); what's done said.
async function copyBraveCookies(site, socket) {
  const now = Date.now() / 1000;
  const cookies = (await braveCookies(site)).filter((c) => !c.expires || c.expires > now);
  if (!cookies.length) return console.log(`Brave has no cookies for ${site}.`);
  const answer = await ask(socket, { to: "browser", setCookies: cookies }).catch(() => null);
  if (!answer?.ok) {
    console.error(answer?.say ?? "The browser isn't running: open it, and again.");
    Deno.exit(1);
  }
  console.log(`${cookies.length} of Brave's cookies for ${site} copied into the browser's: ${cookies.map((c) => c.name).join(", ")}`);
}

export function windowUrl(base, { urls = [], private: priv = false, session = null, restore = null, adopt = null } = {}) {
  if (adopt) base.searchParams.set("adopt", JSON.stringify(adopt)); // (a tab dragged out of another window: its page, live; ui/app.js adoptTab)
  else for (const u of urls) base.searchParams.append("url", u);
  if (session) base.searchParams.set("session", session);
  if (restore) base.searchParams.set("restore", restore); // (a saved session, opened: its id, server.js)
  if (priv) base.searchParams.set("private", "1");
  return base;
}
