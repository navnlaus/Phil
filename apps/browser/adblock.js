// The browser's ad blocking, as Brave's and uBlock Origin's: their lists (EasyList,
// EasyPrivacy, uBlock's own, Peter Lowe's), fetched once a week into ~/.cache/phil/browser:
//
//   filters.txt     every list, its !#include's in it and its !#if's decided (as uBlock on
//                   Chromium): salir's web views refuse requests by its network rules
//                   (adblock-rust, Brave's engine)
//   cosmetic.json   what pages are given as they start (salir's cosmetic.rs): uBlock's
//                   scriptlets for the sites that have them (YouTube's: its player's
//                   responses with the ads taken out), and each site's elements hidden
//
// The scriptlets' code is uBlock Origin's (GPL-3.0, github.com/gorhill/uBlock: its
// src/js/resources), as of its latest release: each scriptlet's function and the helpers it
// names, taken from its source as text (nothing of it run here; only in web pages, as
// uBlock runs it). A scriptlet that needs trust (trusted-*) only for uBlock's own lists'
// rules, as uBlock has it.
import { join } from "@std/path";

const AGENT = "phil-browser";
const DAYS = 7;
// What's made from the lists, its version: made again at once when it's not this one (a fix to
// how it's made: 2, uBlock's scriptlets registered as "fn , {" were left out: abort-current-script).
const FORMAT = 2;
const UASSETS = "https://raw.githubusercontent.com/uBlockOrigin/uAssets/master/filters/";
const LISTS = [
  { url: "https://easylist.to/easylist/easylist.txt" },
  { url: "https://easylist.to/easylist/easyprivacy.txt" },
  { url: `${UASSETS}filters.txt`, trusted: true },
  { url: `${UASSETS}badware.txt`, trusted: true },
  { url: `${UASSETS}privacy.txt`, trusted: true },
  { url: `${UASSETS}quick-fixes.txt`, trusted: true },
  { url: `${UASSETS}unbreak.txt`, trusted: true },
  { url: "https://pgl.yoyo.org/adservers/serverlist.php?hostformat=adblockplus&showintro=0&mimetype=plaintext" },
];
const UBLOCK = "https://raw.githubusercontent.com/gorhill/uBlock";
// (Besides src/js/resources/*.js: the classes its scriptlets use.)
const UBLOCK_EXTRA = ["arglist-parser.js", "jsonpath.js", "urlskip.js"];

// uBlock's !#if tokens, as on Chromium.
const ENV = {
  env_chromium: true, env_chrome: true, env_mv3: false, env_firefox: false, env_edge: false, env_safari: false, env_mobile: false,
  env_legacy: false, ext_ublock: true, ext_ubol: false, ext_devbuild: false, cap_html_filtering: false, cap_user_stylesheet: true,
  cap_ipaddress: false, adguard: false, adguard_app_windows: false, adguard_ext_chromium: false, false: false, true: true,
};

// Element-hiding selectors that need uBlock's own (procedural) matching: left out.
const PROCEDURAL = /:(has-text|upward|xpath|remove|style|matches-css|matches-css-before|matches-css-after|min-text-length|watch-attr|matches-path|matches-attr|matches-prop|others|remove-attr|remove-class|matches-media|if|if-not|shadow|-abp-[\w-]+|contains|nth-ancestor|spath)\(/;

export function adblockPaths(dir) {
  return { filters: join(dir, "filters.txt"), cosmetic: join(dir, "cosmetic.json"), format: join(dir, "format") };
}

/** The lists and scriptlets fetched again if they're older than DAYS (or `force`); their paths. */
export async function refreshAdblock(dir, { force = false } = {}) {
  const paths = adblockPaths(dir);
  const st = await Deno.stat(paths.cosmetic).catch(() => null);
  const format = Number(await Deno.readTextFile(paths.format).catch(() => "1"));
  if (!force && format === FORMAT && st?.mtime && Date.now() - st.mtime.getTime() < DAYS * 86_400_000) return paths;
  const lists = await Promise.all(LISTS.map(async (l) => ({ ...l, text: await fetchList(l.url).catch((err) => (console.error(`browser: ${l.url}: ${err.message}`), "")) })));
  if (!lists.some((l) => l.text)) throw new Error("no filter list could be fetched");
  // (uBlock's scriptlets not to be had (GitHub's listing refused: so many an hour): those of the
  // last time, or none, the lists fetched kept all the same; tried again the next day.)
  let stale = false;
  const resources = await fetchScriptlets().catch(async (err) => {
    console.error(`browser: uBlock's scriptlets weren't fetched (${err.message}): the last ones kept`);
    stale = true;
    const was = await Deno.readTextFile(paths.cosmetic).then(JSON.parse).catch(() => ({}));
    return { code: was.code ?? {}, deps: was.deps ?? {}, fn: was.fn ?? {}, aliases: was.aliases ?? {}, trusted: was.trusted ?? [] };
  });
  const cosmetic = { ...resources, ...cosmeticRules(lists, resources) };
  await Deno.mkdir(dir, { recursive: true });
  await write(paths.filters, lists.map((l) => l.text).join("\n"));
  await write(paths.cosmetic, JSON.stringify(cosmetic));
  await write(paths.format, String(FORMAT));
  if (stale) await Deno.utime(paths.cosmetic, new Date(), new Date(Date.now() - (DAYS - 1) * 86_400_000)).catch(() => {});
  return paths;
}

async function write(path, text) {
  await Deno.writeTextFile(`${path}.part`, text);
  await Deno.rename(`${path}.part`, path);
}

async function get(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(60_000), headers: { "user-agent": AGENT } });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  return res.text();
}

// A list with its !#include's put in (beside it, by their relative paths) and its !#if's decided.
async function fetchList(url, depth = 0) {
  const lines = preprocess(await get(url)).split("\n");
  const out = [];
  for (const line of lines) {
    const inc = /^!#include\s+(\S+)/.exec(line);
    if (!inc) {
      out.push(line);
      continue;
    }
    if (depth > 3) continue;
    const sub = new URL(inc[1], url).href;
    if (new URL(sub).origin !== new URL(url).origin) continue; // (as uBlock: from the same place only)
    out.push(await fetchList(sub, depth + 1).catch(() => ""));
  }
  return out.join("\n");
}

function preprocess(text) {
  const out = [];
  const stack = []; // each open !#if: [shown before it, its condition]
  let shown = true;
  for (const line of text.split(/\r?\n/)) {
    const ifm = /^!#if\s+(.+)$/.exec(line);
    if (ifm) {
      stack.push([shown, condition(ifm[1])]);
      shown = shown && stack.at(-1)[1];
      continue;
    }
    if (/^!#else\b/.test(line) && stack.length) {
      const [outer, cond] = stack.at(-1);
      shown = outer && !cond;
      continue;
    }
    if (/^!#endif\b/.test(line) && stack.length) {
      shown = stack.pop()[0];
      continue;
    }
    if (shown) out.push(line);
  }
  return out.join("\n");
}

// "!env_mobile && (ext_ublock || adguard)": with the tokens' values (unknown ones false).
function condition(expr) {
  const tokens = expr.match(/!|&&|\|\||\(|\)|[\w-]+/g) ?? [];
  let i = 0;
  const or = () => {
    let v = and();
    while (tokens[i] === "||") i++, (v = and() || v);
    return v;
  };
  const and = () => {
    let v = not();
    while (tokens[i] === "&&") i++, (v = not() && v);
    return v;
  };
  const not = () => {
    if (tokens[i] === "!") return i++, !not();
    if (tokens[i] === "(") {
      i++;
      const v = or();
      i++;
      return v;
    }
    return ENV[tokens[i++]] === true;
  };
  try {
    return or();
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- scriptlets

// uBlock's scriptlets, from its latest release's source: {code, deps, fn, aliases, trusted}.
async function fetchScriptlets() {
  let tag = "master";
  try {
    const res = await fetch("https://api.github.com/repos/gorhill/uBlock/releases/latest", { signal: AbortSignal.timeout(20_000), headers: { "user-agent": AGENT } });
    tag = (await res.json()).tag_name || "master";
  } catch { /* the newest, then */ }
  const listing = await fetch(`https://api.github.com/repos/gorhill/uBlock/contents/src/js/resources?ref=${encodeURIComponent(tag)}`, { signal: AbortSignal.timeout(20_000), headers: { "user-agent": AGENT } }).then((r) => r.json());
  if (!Array.isArray(listing)) throw new Error("uBlock's scriptlets couldn't be listed");
  const files = [
    ...listing.filter((f) => f.name.endsWith(".js")).map((f) => `src/js/resources/${f.name}`),
    ...UBLOCK_EXTRA.map((f) => `src/js/${f}`),
  ];
  const texts = await Promise.all(files.map((f) => get(`${UBLOCK}/${tag}/${f}`).catch(() => "")));
  return extractScriptlets(texts.join("\n"));
}

/** The scriptlets in uBlock's source (its formatting: top-level declarations end with "}" alone on a line). */
export function extractScriptlets(source) {
  const defs = new Map(); // a function's or class's name -> its source
  for (const m of source.matchAll(/^(?:export\s+)?((?:async\s+)?function\*?\s+(\w+)|class\s+(\w+))[\s\S]*?^\}[ \t]*$/gm)) {
    defs.set(m[2] ?? m[3], m[0].replace(/^export\s+/, ""));
  }
  const regs = []; // {ident, name, aliases, deps, trusted}
  const objectOf = (from) => {
    const end = source.indexOf("\n});", from);
    return end < 0 ? "" : source.slice(from, end);
  };
  const strs = (s) => [...(s ?? "").matchAll(/(['"])(.*?)\1/g)].map((m) => m[2]);
  const details = (obj, ident) => ({
    ident,
    name: /\bname:\s*(['"])(.+?)\1/.exec(obj)?.[2],
    aliases: strs(/\baliases:\s*\[([^\]]*)\]/.exec(obj)?.[1]),
    deps: (/\bdependencies:\s*\[([^\]]*)\]/.exec(obj)?.[1] ?? "").split(",").map((s) => s.trim()).filter(Boolean),
    trusted: /\brequiresTrust:\s*true/.test(obj),
  });
  for (const m of source.matchAll(/^registerScriptlet\(\s*(\w+)\s*,\s*\{/gm)) regs.push(details(objectOf(m.index), m[1])); // ("fn , {": as some of its files have it)
  for (const m of source.matchAll(/^builtinScriptlets\.push\(\{/gm)) {
    const obj = objectOf(m.index);
    regs.push(details(obj, /\bfn:\s*(\w+)/.exec(obj)?.[1]));
  }
  const nameOf = new Map(regs.filter((r) => r.ident && r.name).map((r) => [r.ident, r.name]));
  const out = { code: {}, deps: {}, fn: {}, aliases: {}, trusted: [] };
  for (const r of regs) {
    if (!r.name || !r.ident || !defs.has(r.ident)) continue;
    out.code[r.name] = defs.get(r.ident);
    out.fn[r.name] = r.ident;
    out.deps[r.name] = r.deps.map((d) => (/^['"]/.test(d) ? d.slice(1, -1) : nameOf.get(d))).filter(Boolean);
    for (const a of r.aliases) out.aliases[a] = r.name;
    if (r.trusted) out.trusted.push(r.name);
  }
  return out;
}

// ---------------------------------------------------------------- the lists' cosmetic rules

// "a.com,~b.com,c.*": its hosts and those it's not for.
function domainsOf(list) {
  const yes = [], not = [];
  for (const d of list.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)) {
    if (d.startsWith("/")) continue; // (a regex: not done)
    if (d.startsWith("~")) not.push(d.slice(1));
    else yes.push(d);
  }
  return { yes, not };
}

// A +js(...)'s arguments: split at the commas that aren't escaped, each unquoted.
function scriptletArgs(inner) {
  const args = [];
  let cur = "";
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i];
    if (c === "\\" && inner[i + 1] === ",") cur += ",", i++;
    else if (c === ",") args.push(cur), (cur = "");
    else cur += c;
  }
  args.push(cur);
  return args.map((a) => {
    a = a.trim();
    const q = /^(["'`])([\s\S]*)\1$/.exec(a);
    return q ? q[2].replaceAll(`\\${q[1]}`, q[1]) : a;
  });
}

function cosmeticRules(lists, resources) {
  const js = {}, jsGeneric = [], jsExcept = {}, css = {}, cssExcept = {};
  const add = (map, key, v) => (map[key] ??= []).push(v);
  const known = (name) => resources.code[name] ? name : resources.aliases[name] ?? null;
  for (const { text, trusted } of lists) {
    for (const line of text.split("\n")) {
      const m = /^([^#!\s][^#]*?|)(#@?#)(.+)$/.exec(line.trim());
      if (!m) continue;
      const [, domains, sep, body] = m;
      if (!/^[\w.*~,-]*$/.test(domains)) continue; // (a network rule with a # in it: not one of these)
      const exception = sep === "#@#";
      const { yes, not } = domainsOf(domains);
      if (body.startsWith("+js(") && body.endsWith(")")) {
        const inner = body.slice(4, -1);
        if (exception && !inner.trim()) {
          for (const d of yes) add(jsExcept, d, "");
          continue;
        }
        const args = scriptletArgs(inner);
        let name = args.shift();
        if (!/\.(js|fn)$/.test(name)) name += ".js";
        name = known(name);
        if (!name || (resources.trusted.includes(name) && !trusted)) continue;
        if (exception) {
          for (const d of yes) add(jsExcept, d, `${name}\t${args.join("\t")}`);
          continue;
        }
        const rule = not.length ? [name, args, not] : [name, args];
        if (yes.length) for (const d of yes) add(js, d, rule);
        else if (trusted) jsGeneric.push(rule);
        continue;
      }
      // Elements hidden: a site's only (every site's: too many to give every page).
      if (/^[+^]/.test(body) || PROCEDURAL.test(body) || !yes.length) continue;
      if (exception) for (const d of yes) add(cssExcept, d, body);
      else if (!not.length) for (const d of yes) add(css, d, body);
    }
  }
  return { js, jsGeneric, jsExcept, css, cssExcept };
}
