// Userscripts: .user.js files in ~/.config/phil/userscripts (phil's own put there once, from
// ./userscripts/; yours beside them), each with the common header (Greasemonkey's,
// Tampermonkey's), what of it is read:
//
//   // ==UserScript==
//   // @name         4chan threads
//   // @description  What it does
//   // @match        https://boards.4chan.org/*/thread/*     ("*": anything; @include the same)
//   // @run-at       document-start | document-end | document-idle   (document-end if none)
//   // @all-frames   (in frames too, not only the page)
//   // @require      phil:style      (phil's look: themes/base.css, markdown.css; as phil.style)
//   // @require      phil:markdown   (phil's Markdown: phil.markdown.render(md).html, .safe(html))
//   // @require      phil:mdtextarea (a textarea a Markdown editor: phil.mdTextarea(el), phil.mdTextareas(selector))
//   // ==/UserScript==
//
// The ones switched on, put together (what they @require first, then theirs at its time) in one
// file salir runs them from (its userscripts option: salir's userscripts.rs), written again as
// they change or are switched. GM_addStyle(css) there for the scripts that use it.

import { basename, dirname, join } from "@std/path";

const BUNDLED = new URL("./userscripts/", import.meta.url);
// The fingerprints (sha-256) of phil's scripts as first put in folders, before they were kept.
const PHIL_SHIPPED = { "4chan-threads.user.js": "a1b50600c1b83e6939fb4cd9116d572d729c816c9c9ceea299858f88c8b95684" };
const sha = async (text) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))].map((b) => b.toString(16).padStart(2, "0")).join("");
const ENGINE_UI = new URL("../../engine/ui/", import.meta.url);
const THEMES = new URL("../../themes/", import.meta.url);

export const userscriptsDir = () => join(Deno.env.get("XDG_CONFIG_HOME") || join(Deno.env.get("HOME") ?? "/", ".config"), "phil", "userscripts");

/** A script's header: {name, description, matches, runAt, frames, requires}. */
export function header(text) {
  const block = /\/\/\s*==UserScript==([\s\S]*?)\/\/\s*==\/UserScript==/.exec(text)?.[1] ?? "";
  const h = { name: "", description: "", matches: [], runAt: "document-end", frames: false, requires: [] };
  for (const line of block.split("\n")) {
    const m = /^\s*\/\/\s*@([\w-]+)\s*(.*?)\s*$/.exec(line);
    if (!m) continue;
    const [, key, value] = m;
    if (key === "name" && !h.name) h.name = value;
    else if (key === "description" && !h.description) h.description = value;
    else if (key === "match" || key === "include") h.matches.push(value);
    else if (key === "run-at") h.runAt = value;
    else if (key === "all-frames" || key === "allFrames") h.frames = value !== "false";
    else if (key === "noframes") h.frames = false;
    else if (key === "require") h.requires.push(value);
  }
  return h;
}

// phil's pieces a script may @require: their code, as it's put before the script's.
async function requirement(name) {
  if (name === "phil:style") {
    const css = (await Promise.all([new URL("base.css", THEMES), new URL("markdown.css", ENGINE_UI)].map((u) => Deno.readTextFile(u)))).join("\n")
      // (A web page scrolls: not an app's window, held to its size.)
      + "\n:where(html, body) { height: auto; overflow: visible; }\n:where(html) { overflow-y: auto; }\n";
    return `phil.style = ${JSON.stringify(css)}; GM_addStyle(phil.style);`;
  }
  if (name === "phil:mdtextarea") {
    // (A textarea a Markdown editor: phil.mdTextarea(el), phil.mdTextareas(selector); its preview
    // phil's Markdown's, if it's @required too.)
    const src = (await Deno.readTextFile(new URL("mdtextarea.js", ENGINE_UI))).replace(/^export /gm, "");
    return `{ const m = (() => {\n${src}\nreturn { markdownTextarea, markdownTextareas };\n})();
const opts = (o = {}) => ({ render: phil.markdown ? (md) => phil.markdown.render(md).html : null, ...o });
phil.mdTextarea = (el, o) => m.markdownTextarea(el, opts(o));
phil.mdTextareas = (selector, o) => m.markdownTextareas(selector, opts(o)); }`;
  }
  if (name === "phil:markdown") {
    const src = (await Deno.readTextFile(new URL("markdown.js", ENGINE_UI))).replace(/^export /gm, "");
    return `phil.markdown = (() => {\n${src}\nreturn { render, safe, toMarkdown };\n})();`;
  }
  return `console.warn(${JSON.stringify(`userscript: @require ${name}: not one phil has (phil:style, phil:markdown, phil:mdtextarea)`)});`;
}

const PRELUDE = `
const phil = {};
// (A style: in the page's head, or its root before there's a head, as soon as there's one.)
const GM_addStyle = (css) => {
  const style = document.createElement("style");
  style.textContent = css;
  const put = () => (document.head || document.documentElement).append(style);
  if (document.documentElement) put();
  else new MutationObserver((_, o) => document.documentElement && (o.disconnect(), put())).observe(document, { childList: true });
  return style;
};`;

// When it runs: at once (document-start), once the document's there (document-end), or a moment
// after (document-idle).
const WHEN = {
  "document-start": "run();",
  "document-end": `if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", run, { once: true }); else run();`,
  "document-idle": `const idle = () => setTimeout(run, 0); if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", idle, { once: true }); else idle();`,
};

export function createUserscripts({ settings, setSettings, cacheDir, onChange }) {
  const dir = userscriptsDir();
  const file = join(cacheDir, "userscripts.json");

  // phil's own: put in the folder, and kept up to date there while unedited (its fingerprint the
  // one phil put there); taken away or edited, left so. (Fingerprints: settings' userscriptsSeeded,
  // name -> sha-256; a name in the older list, or no fingerprint, matched against PHIL_SHIPPED.)
  async function seed() {
    await Deno.mkdir(dir, { recursive: true });
    const was = settings().userscriptsSeeded ?? {};
    const seeded = Array.isArray(was) ? Object.fromEntries(was.map((n) => [n, PHIL_SHIPPED[n] ?? null])) : { ...was };
    const names = [];
    try {
      for await (const e of Deno.readDir(BUNDLED)) if (e.name.endsWith(".user.js")) names.push(e.name);
    } catch { /* none of phil's here */ }
    for (const name of names) {
      const text = await Deno.readTextFile(new URL(name, BUNDLED));
      const now = await sha(text);
      const to = join(dir, name);
      const there = await Deno.readTextFile(to).catch(() => null);
      if (!(name in seeded)) {
        if (there === null) await Deno.writeTextFile(to, text); // (new: put there)
        seeded[name] = there === null ? now : null;
      } else if (there !== null && seeded[name] && (await sha(there)) === seeded[name] && seeded[name] !== now) {
        await Deno.writeTextFile(to, text); // (unedited, an older one of phil's: the new one)
        seeded[name] = now;
      }
    }
    setSettings({ userscriptsSeeded: seeded });
  }

  /** The scripts in the folder: {file, name, description, matches, runAt, frames, requires, enabled}. */
  // (`texts`: each with its text too, for build(): read once.)
  async function list({ texts = false } = {}) {
    const off = new Set(settings().userscriptsOff ?? []);
    const out = [];
    for await (const e of Deno.readDir(dir)) {
      if (!e.isFile || !e.name.endsWith(".user.js")) continue;
      const path = join(dir, e.name);
      const text = await Deno.readTextFile(path).catch(() => "");
      const h = header(text);
      out.push({ file: path, ...h, name: h.name || e.name.replace(/\.user\.js$/, ""), enabled: !off.has(e.name), ...(texts ? { text } : {}) });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  // The ones switched on, put together for salir. Its answer: the patterns of the scripts changed
  // since the last time (edited, added, gone, switched; as they were and are now): their pages
  // to load again, with them as they are now.
  let before = null; // file -> {text, enabled, matches}
  async function build() {
    const scripts = [], now = new Map();
    for (const s of await list({ texts: true })) {
      const text = s.text;
      now.set(s.file, { text, enabled: s.enabled, matches: s.matches });
      if (!s.enabled || !s.matches.length) continue;
      const requires = (await Promise.all(s.requires.map(requirement))).join("\n");
      const code = `(() => {${PRELUDE}\n${requires}\nconst run = () => {\n${text}\n};\n${WHEN[s.runAt] ?? WHEN["document-end"]}\n})();\n//# sourceURL=userscript:${encodeURIComponent(basename(s.file))}`;
      scripts.push({ name: s.name, matches: s.matches, frames: s.frames, code });
    }
    await Deno.mkdir(dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    await Deno.writeTextFile(tmp, JSON.stringify(scripts));
    await Deno.rename(tmp, file);
    const changed = new Set();
    if (before) {
      for (const f of new Set([...before.keys(), ...now.keys()])) {
        const [a, b] = [before.get(f), now.get(f)];
        if (a?.text === b?.text && a?.enabled === b?.enabled) continue;
        for (const x of [a, b]) if (x?.enabled) x.matches.forEach((m) => changed.add(m));
      }
    }
    before = now;
    return [...changed];
  }

  // (The folder watched: a script edited, added or gone, the file again; the windows told.)
  let timer = 0;
  const changed = () => {
    clearTimeout(timer);
    timer = setTimeout(() => build().then((changed) => changed.length && onChange(changed)).catch((err) => console.error(`browser: userscripts: ${err.message}`)), 300);
  };
  const ready = seed().then(build).then(() => {
    (async () => {
      for await (const _ of Deno.watchFs(dir)) changed();
    })().catch(() => {});
  }).catch((err) => console.error(`browser: userscripts: ${err.message}`));

  return {
    file,
    dir,
    ready,
    list: () => list(),
    /** `name` (its file's) switched on or off. */
    async enable(name, on) {
      const off = new Set(settings().userscriptsOff ?? []);
      on ? off.delete(name) : off.add(name);
      setSettings({ userscriptsOff: [...off] });
      onChange(await build());
    },
    /** A new script, its header filled in: its path. */
    async create(name) {
      const slug = String(name || "new").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "new";
      let path = join(dir, `${slug}.user.js`);
      for (let i = 2; await Deno.stat(path).catch(() => null); i++) path = join(dir, `${slug}-${i}.user.js`);
      await Deno.writeTextFile(path, `// ==UserScript==
// @name         ${name || "New userscript"}
// @description  What it does
// @match        https://example.com/*
// @run-at       document-end
// @require      phil:style
// @require      phil:markdown
// ==/UserScript==

// phil.markdown.render(md).html: phil's Markdown as HTML; GM_addStyle(css): a style for the page.
document.body.style.outline = "2px solid var(--accent)";
`);
      return path;
    },
  };
}
