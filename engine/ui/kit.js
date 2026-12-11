// What every app's pages share (served at /engine/ui/kit.js).

/**
 * Shown inside another app's window (an <iframe>, see appUrl): closing
 * returns to that app instead of closing the window.
 */
const embedId = new URLSearchParams(location.search).get("embedded");

// The session's cookie lost (a window's cookies gone, once: every request refused, the page empty):
// set again (its server's token, as the window opened with it: the page has it, engine/server.js),
// the request refused done again, once. (Its live connections, EventSource's, don't come back from a refusal: its page's, as it's loaded again.)
const sessionToken = document.querySelector('meta[name="phil-session"]')?.getAttribute("content");
if (sessionToken) {
  const nativeFetch = globalThis.fetch;
  let healing = null;
  const heal = () => (healing ??= nativeFetch(`/?token=${encodeURIComponent(sessionToken)}`, { redirect: "manual", credentials: "same-origin" })
    .then(() => console.warn("phil: the session's cookie was gone: set again"), () => {})
    .finally(() => setTimeout(() => (healing = null), 2000)));
  const own = (input) => {
    try {
      return new URL(input instanceof Request ? input.url : String(input), location.href).origin === location.origin;
    } catch {
      return false;
    }
  };
  globalThis.fetch = async function fetch(input, init) {
    const res = await nativeFetch(input, init);
    // (The session's refusal only: an app's own 403, a folder that can't be read, a camera's wrong password, isn't asked twice.)
    if (res.status !== 403 || res.headers.get("x-phil-session") !== "none" || !own(input) || input instanceof Request) return res;
    await heal();
    return nativeFetch(input, init);
  };
}
export const embedded = globalThis.parent !== globalThis && !!embedId;

// Shown in phil: its terminal's keys go to it, wherever the keyboard is here too: Ctrl+` (the key
// left of 1: Ctrl+° on an Icelandic keyboard) opens and closes it, Super+< puts it in the
// background, Ctrl+Tab (Shift: back) and Alt+1…9 pick the one it shows (phil's terminal.js).
if (embedded) {
  addEventListener("keydown", (e) => {
    let message = null;
    const digit = /^Digit([1-9])$/.exec(e.code)?.[1] ?? (/^[1-9]$/.test(e.key) ? e.key : null);
    if ((e.code === "Backquote" || e.key === "`" || e.key === "°") && !e.altKey && !e.shiftKey && e.ctrlKey && !e.metaKey) {
      message = { key: "toggle" };
    } else if ((e.code === "IntlBackslash" || e.key === "<") && !e.altKey && !e.ctrlKey && e.metaKey) {
      message = { key: "background" };
    } else if (e.ctrlKey && !e.altKey && !e.metaKey && e.key === "Tab") {
      message = { key: "switch", which: e.shiftKey ? "previous" : "next" };
    } else if (e.altKey && !e.ctrlKey && !e.shiftKey && !e.metaKey && digit) {
      message = { key: "switch", which: Number(digit) };
    }
    if (!message) return;
    e.preventDefault();
    e.stopPropagation();
    parent.postMessage({ engine: "terminal", ...message, embed: embedId }, location.origin);
  }, true);
}

// Messages between an app and the one it's shown in (see appUrl) are told
// apart by origin and the embedded view's id.
const ours = (e) => e.origin === location.origin;

/** The id of the embedded view at `url` (from appUrl), which its messages carry. */
export const embedOf = (url) => new URL(url).searchParams.get("embedded");

/**
 * Tells the app this one is shown in something: {engine: "ready" | "close"},
 * or the app's own (imageview's {app, showing}). Marked as this view's.
 */
export function tellParent(message) {
  if (embedded) parent.postMessage({ ...message, embed: embedId }, location.origin);
  else engine?.send({ phil: "tell", message }); // (a window opened over another's: to that one, openOver's onMessage)
}

// A theme edited while the app runs (in ~/.config/phil/themes, see
// engine/themes.js) is loaded again: the page's stylesheets are, each new one
// replacing the old once it has loaded, so nothing flickers. The document
// gets a "themes-changed" event, also for a theme added or removed.
if (globalThis.EventSource) {
  new EventSource(new URL("../styles", import.meta.url)).onmessage = () => {
    document.dispatchEvent(new Event("themes-changed")); // for a page that lists them (phil)
    for (const link of document.querySelectorAll("link[rel=stylesheet]")) {
      const url = new URL(link.href);
      url.searchParams.set("v", Date.now());
      const fresh = link.cloneNode();
      fresh.href = url.href;
      fresh.onload = fresh.onerror = () => link.remove();
      link.after(fresh);
    }
  };
}

// A window of the engine's (salir's: engine/salir.js) has window.salir: its page
// talks to the engine through it. (In a plain browser, --browser, it's not there.)
const engine = globalThis.salir ?? null;

// Scrollbars thin, as the theme has them (themes/base.css): the "blink" class.
if (globalThis.navigator?.userAgentData) document.documentElement.classList.add("blink");

/**
 * The page is styled and running (the engine notes it); shown inside another app,
 * that app gives it the keyboard (a page in a frame can't take it itself).
 */
export function ready(detail = "") {
  if (embedded) tellParent({ engine: "ready" });
  else engine?.send({ phil: "ready", detail });
}

/** Closes the window, or the embedded view. */
export function closeWindow() {
  if (embedded) return tellParent({ engine: "close" });
  if (engine) return engine.close();
  fetch("/api/quit", { method: "POST" }).finally(() => globalThis.close()); // --browser
}

/**
 * Opens `app` in a window of its own (`params`: its window's, as appUrl's), over
 * this one: on Hyprland in this window's tile, as if inside it, till it's taken
 * out (engine/hyprland.js). `onMessage`: what its page tells (tellParent).
 * Resolves when that window's closed. Only in the engine's windows (salir's):
 * elsewhere null, and the app's to show inside (appUrl).
 */
export function openOver(app, params, { onMessage = () => {} } = {}) {
  if (!engine) return null;
  const request = Math.random().toString(36).slice(2);
  engine.send({ phil: "open", app, params, request });
  return new Promise((resolve) => {
    const stop = engine.on((m) => {
      if (m?.request !== request) return;
      if (m.phil === "told") return void onMessage(m.message);
      if (m.phil !== "closed") return;
      stop();
      resolve();
    });
  });
}

/**
 * The URL that shows another app inside this page (an <iframe>), e.g.
 * appUrl("jsonedit", { file }): `params` go in its query. It's served on this
 * page's origin (/engine/embed/, see engine/server.js), and gets ?embedded, so
 * its close button comes back here. Its messages carry that id (embedOf).
 */
export function appUrl(app, params = {}) {
  const url = new URL(`/engine/embed/${app}/`, location.origin);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  url.searchParams.set("embedded", Math.random().toString(36).slice(2));
  return url.href;
}

/**
 * Copies to the desktop's clipboard (and so Omarchy's clipboard history),
 * through the engine; the browser's clipboard if that's not available.
 */
export async function copyText(text) {
  try {
    if ((await fetch("/engine/clipboard", { method: "PUT", body: text })).ok) return;
  } catch { /* not served: --browser without wl-clipboard, say */ }
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = Object.assign(document.createElement("textarea"), { value: text });
    document.body.append(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
  }
}

/** What's on the desktop's clipboard ("" if nothing); see copyText. */
export async function pasteText() {
  try {
    const res = await fetch("/engine/clipboard");
    if (res.ok) return await res.text();
  } catch { /* see copyText */ }
  return await navigator.clipboard.readText().catch(() => "");
}

/**
 * The copy and paste keys, however they're pressed: Ctrl+C / Ctrl+V,
 * Ctrl+Insert / Shift+Insert (what Omarchy's Super+C / Super+V send to windows
 * tagged as terminals), and Super+C / Super+V themselves. Cut: Ctrl+X,
 * Shift+Delete. Returns "copy", "cut", "paste" or null.
 */
export function clipboardKey(e) {
  const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  const mod = (e.ctrlKey || e.metaKey) && !e.altKey;
  // (Ctrl+Shift+C / V too: what Omarchy's Super+C / Super+V send a window tagged a terminal, as
  // phil's are, wherever its focus is; Ctrl+Insert / Shift+Insert what it sent before.)
  const term = e.ctrlKey && e.shiftKey && !e.altKey;
  if ((mod && !e.shiftKey && k === "c") || (term && k === "c") || (e.ctrlKey && !e.shiftKey && k === "Insert")) return "copy";
  if ((mod && !e.shiftKey && k === "x") || (e.shiftKey && !e.ctrlKey && k === "Delete")) return "cut";
  if ((mod && !e.shiftKey && k === "v") || (term && k === "v") || (e.shiftKey && !e.ctrlKey && k === "Insert")) return "paste";
  return null;
}

/**
 * Keeps keyboard focus on `el` (a page's main view, or a function giving it):
 * now, and whenever the window or embedded view gets focus back with nothing
 * in particular focused.
 */
export function holdFocus(el) {
  const take = () => {
    const active = document.activeElement;
    const target = typeof el === "function" ? el() : el;
    if (!active || active === document.body || active === document.documentElement) target.focus({ preventScroll: true });
  };
  addEventListener("focus", take);
  // Shown inside another app: focus() does nothing here till that app has given
  // this frame the keyboard; it says so once it has (see ready()).
  if (embedded) addEventListener("message", (e) => ours(e) && e.data?.engine === "focus" && take());
  take();
}

/**
 * Shown inside another app: `fn` runs when that app asks this one to close
 * (Esc pressed while it still had the keyboard).
 */
export function onCloseRequest(fn) {
  if (!embedded) return;
  addEventListener("message", (e) => ours(e) && e.data?.engine === "close-request" && fn());
}

// Whether this page has changes not saved, said to the engine as it changes (and "none" as the
// page goes): it doesn't restart or quit over them, unasked (Preferences' Restart, an update's:
// what was typed in an editor went with its window).
const page = crypto.randomUUID();
let saidUnsaved = false;
export function unsaved(on) {
  if (!!on === saidUnsaved) return;
  saidUnsaved = !!on;
  try {
    (globalThis.salir ?? globalThis.top?.salir)?.send({ phil: "unsaved", on: saidUnsaved, who: page });
  } catch { /* not the engine's window */ }
}
addEventListener("pagehide", () => unsaved(false));

/**
 * In a window of its own: `fn` runs when the window's asked to close (its close button, the window
 * manager's key), in place of its closing: it closes it (closeWindow) or not, what isn't saved
 * asked about first. (It closed at once, unasked.) One question at a time.
 */
export function onWindowClose(fn) {
  if (embedded) return;
  let asking = false;
  engine?.onCloseRequest?.(async () => {
    if (asking) return;
    asking = true;
    try {
      await fn();
    } finally {
      asking = false;
    }
  });
}

// A box over the page with `message`: a question (OK and Cancel), a text to type (`input`: what's
// in it first), or only something said (`cancel` null). The webview's own confirm(), prompt() and
// alert() aren't shown in the engine's windows (salir draws them: no window of the toolkit's to
// put one in): confirm() answered no at once, unseen, alert() said nothing, so "Close without
// saving?" could never be answered yes and what went wrong was never told.
function box(message, { input = null, ok = "OK", cancel = "Cancel" } = {}) {
  return new Promise((resolve) => {
    const dialog = document.createElement("dialog");
    dialog.className = "kit-password kit-ask";
    const form = document.createElement("form");
    dialog.append(form);
    form.innerHTML = `<label style="white-space: pre-wrap"></label><div><input type="text" spellcheck="false"><button type="submit"></button><button type="button"></button></div>`;
    form.querySelector("label").textContent = String(message);
    const field = form.querySelector("input"), yes = form.querySelector("button[type=submit]"), no = form.querySelector("button[type=button]");
    yes.textContent = ok;
    no.textContent = cancel ?? "";
    no.hidden = cancel === null;
    field.hidden = input === null;
    field.value = input ?? "";
    const back = document.activeElement;
    let answered = false;
    const done = (value) => {
      if (answered) return;
      answered = true;
      dialog.close();
      dialog.remove();
      back?.focus?.({ preventScroll: true });
      resolve(value);
    };
    form.onsubmit = (e) => (e.preventDefault(), done(input === null ? true : field.value));
    no.onclick = () => done(input === null ? false : null);
    form.onkeydown = (e) => {
      e.stopPropagation(); // typing here isn't the page's
      if (e.key === "Escape") e.preventDefault(), done(input === null ? false : null);
    };
    dialog.addEventListener("cancel", (e) => (e.preventDefault(), done(input === null ? false : null)));
    document.body.append(dialog);
    dialog.showModal();
    (input === null ? yes : field).focus();
    if (input !== null) field.select();
  });
}

/** A question asked over the page (confirm()'s place): resolves to true (`ok`) or false. */
export const ask = (message, { ok = "OK", cancel = "Cancel" } = {}) => box(message, { ok, cancel });
/** A text asked for (prompt()'s place): resolves to it, or null when cancelled. */
export const askText = (message, value = "") => box(message, { input: String(value ?? "") });
/** Something said over the page (alert()'s place), till it's dismissed. */
export const say = (message) => box(message, { cancel: null });
// alert() itself, in the engine's windows: said so (it doesn't wait for it to be read, as alert() did).
if (globalThis.salir || globalThis.top?.salir) globalThis.alert = (message) => void say(message);

/**
 * Asks for a password (to save with sudo, say), in a small box over the page,
 * over a dialog that's open too (a modal one of its own: anything else would be
 * under that one, out of reach). Resolves to it, or null when cancelled. It
 * isn't kept anywhere.
 */
export function askPassword(message, { ok = "Save" } = {}) {
  return new Promise((resolve) => {
    const box = document.createElement("dialog");
    box.className = "kit-password";
    const form = document.createElement("form");
    box.append(form);
    form.innerHTML = `<label></label><div><input type="password" autocomplete="current-password" spellcheck="false"><button type="submit">Save</button><button type="button">Cancel</button></div>`;
    form.querySelector("label").textContent = message;
    form.querySelector("button[type=submit]").textContent = ok;
    const input = form.querySelector("input");
    const back = document.activeElement;
    let answered = false;
    const done = (value) => {
      if (answered) return;
      answered = true;
      box.close();
      box.remove();
      back?.focus?.({ preventScroll: true });
      resolve(value);
    };
    form.onsubmit = (e) => (e.preventDefault(), done(input.value));
    form.querySelector("button[type=button]").onclick = () => done(null);
    form.onkeydown = (e) => {
      e.stopPropagation(); // typing here isn't the page's
      if (e.key === "Escape") e.preventDefault(), done(null);
    };
    box.addEventListener("cancel", (e) => (e.preventDefault(), done(null))); // Esc, as the browser has it
    document.body.append(box);
    box.showModal();
    input.focus();
  });
}

/**
 * Tooltips drawn by the page, for every element with a title (or data-tip):
 * the theme's (.kit-tip in themes/base.css), not the system's. Shown after a moment on hover,
 * at once when moving on from one just shown; gone on a click, a key, a
 * scroll, or leaving; none during a drag. A title moves to data-tip when first hovered, so the
 * browser's own doesn't show as well; setting it again later works. Inside an
 * open dialog, the tip goes in it (a modal one is over everything else).
 */
export function tooltips() {
  if (tooltips.on) return;
  tooltips.on = true;
  const tip = document.createElement("div");
  tip.className = "kit-tip";
  tip.setAttribute("role", "tooltip");
  tip.hidden = true;
  let target = null, timer = 0, hiddenAt = 0, x = 0, y = 0;

  const textOf = (el) => {
    if (el.hasAttribute("title")) {
      el.dataset.tip = el.getAttribute("title");
      el.removeAttribute("title");
    }
    return el.dataset.tip;
  };
  const show = () => {
    const text = target?.isConnected && textOf(target);
    if (!text) return;
    const host = target.closest("dialog[open]") ?? document.body;
    if (tip.parentNode !== host) host.append(tip);
    tip.textContent = text;
    tip.hidden = false;
    // Under the pointer, kept inside the window: above it near the bottom, to the left near the right.
    const { width, height } = tip.getBoundingClientRect();
    const left = x + 12 + width > innerWidth - 4 ? Math.max(4, x - width - 8) : x + 12;
    const top = y + 20 + height > innerHeight - 4 ? Math.max(4, y - height - 10) : y + 20;
    tip.style.left = `${left}px`;
    tip.style.top = `${top}px`;
  };
  const hide = () => {
    clearTimeout(timer);
    if (!tip.hidden) hiddenAt = Date.now();
    tip.hidden = true;
  };

  addEventListener("pointerover", (e) => {
    const found = e.target.closest?.("[title], [data-tip]");
    const el = found?.tagName === "IFRAME" ? null : found; // a frame's title names it for screen readers: it isn't a tip
    if (el === target) return;
    hide();
    target = el;
    if (!el || e.buttons || !textOf(el)) return; // none while dragging
    x = e.clientX;
    y = e.clientY;
    timer = setTimeout(show, Date.now() - hiddenAt < 500 ? 0 : 450);
  }, true);
  addEventListener("pointermove", (e) => {
    if (tip.hidden) (x = e.clientX), (y = e.clientY);
  }, { passive: true, capture: true });
  addEventListener("pointerout", (e) => {
    if (target && !target.contains(e.relatedTarget)) hide(), (target = null);
  }, true);
  for (const type of ["pointerdown", "keydown", "wheel", "blur"]) addEventListener(type, () => (hide(), (target = null)), true);
  addEventListener("scroll", hide, { capture: true, passive: true });
}

/**
 * Right-click in a text field: its menu (undo, redo, cut, copy, paste, delete,
 * select all), as a browser's. In the engine's windows (salir's) only, which
 * show none of their own; in a browser, the browser's. Cut, copy and paste go
 * through the desktop's clipboard as the keys do (copyText, pasteText); the
 * field's focus and selection are given back before each. Every app's, as it
 * loads this; an app's own menu for its fields, if it has one, is left alone
 * (a listener before this one that prevents the default). Open and closed, a
 * "kit-popover" event on the window ({detail: true | false}): an app whose
 * embeds (salir's web views) are over its page has them leave the pointer to
 * it meanwhile, or the menu's clicks are theirs.
 */
const fieldItems = new WeakMap(); // a field -> its own items (fieldMenuItems)
/**
 * A field's own items in its right-click menu, after Paste: [{label, run(text):
 * given what's on the clipboard, paste: true (only when there's something to
 * paste) or not}].
 */
export function fieldMenuItems(field, items) {
  fieldItems.set(field, items);
}
const FIELD = "input:not([type=checkbox], [type=radio], [type=button], [type=submit], [type=reset], [type=range], [type=color], [type=file], [type=image], [type=hidden]), textarea";
function fieldMenus() {
  let menu = null;
  const close = () => {
    if (!menu) return;
    menu.remove();
    menu = null;
    dispatchEvent(new CustomEvent("kit-popover", { detail: false }));
  };
  addEventListener("pointerdown", (e) => menu && !menu.contains(e.target) && close(), true);
  addEventListener("keydown", (e) => menu && e.key === "Escape" && (e.preventDefault(), close()), true);
  addEventListener("blur", close);
  addEventListener("resize", close);
  addEventListener("contextmenu", (e) => {
    if (e.defaultPrevented) return;
    const f = e.target.closest?.(FIELD);
    if (!f) return;
    e.preventDefault();
    close();
    // (Its selection once what its focus does is done: a field selecting all as it's focused,
    // the address bar's, does it a moment after.)
    setTimeout(() => openFieldMenu(f, e.clientX, e.clientY));
  });
  function openFieldMenu(f, x, y) {
    let from = null, to = null;
    try {
      (from = f.selectionStart), (to = f.selectionEnd);
    } catch { /* (a kind with no selection: number, email) */ }
    const some = from !== null && from !== to, fixed = f.readOnly || f.disabled, secret = f.type === "password";
    const back = () => {
      f.focus();
      try {
        if (from !== null) f.setSelectionRange(from, to);
      } catch { /* (as above) */ }
    };
    const chosen = () => f.value.slice(from ?? 0, to ?? f.value.length);
    const items = [
      ["Undo", "Ctrl+Z", !fixed, () => document.execCommand("undo")],
      ["Redo", "Ctrl+Shift+Z", !fixed, () => document.execCommand("redo")],
      null,
      ["Cut", "Ctrl+X", !fixed && !secret && some, () => copyText(chosen()).then(() => (back(), document.execCommand("delete")))],
      ["Copy", "Ctrl+C", !secret && some, () => copyText(chosen())],
      ["Paste", "Ctrl+V", !fixed, () => pasteText().then((t) => t && (back(), document.execCommand("insertText", false, t)))],
      ...(fieldItems.get(f) ?? []).map((it) => [it.label, it.key ?? "", !fixed, () => (it.paste ? pasteText() : Promise.resolve("")).then((t) => (!it.paste || t) && it.run(t))]),
      ["Delete", "", !fixed && some, () => document.execCommand("delete")],
      null,
      ["Select all", "Ctrl+A", !!f.value, () => f.select()],
    ];
    menu = document.createElement("div");
    menu.className = "kit-menu";
    menu.setAttribute("role", "menu");
    for (const it of items) {
      if (!it) {
        menu.append(document.createElement("hr"));
        continue;
      }
      const [label, key, on, run] = it;
      const b = document.createElement("button");
      b.type = "button";
      b.setAttribute("role", "menuitem");
      b.disabled = !on;
      b.innerHTML = `<span></span><kbd></kbd>`;
      b.firstChild.textContent = label;
      b.lastChild.textContent = key;
      b.addEventListener("pointerdown", (ev) => ev.preventDefault()); // (the field keeps the keyboard)
      b.addEventListener("click", () => {
        close();
        back();
        run();
      });
      menu.append(b);
    }
    (f.closest("dialog[open]") ?? document.body).append(menu);
    dispatchEvent(new CustomEvent("kit-popover", { detail: true }));
    const { width, height } = menu.getBoundingClientRect();
    menu.style.left = `${Math.max(4, Math.min(x, innerWidth - width - 4))}px`;
    menu.style.top = `${Math.max(4, Math.min(y, innerHeight - height - 4))}px`;
  }
}
// (A frame in an engine's window too: salir's is its top's.)
const inEngine = (() => {
  try {
    return !!(globalThis.salir ?? globalThis.top?.salir);
  } catch {
    return false;
  }
})();
if (inEngine && typeof document !== "undefined") fieldMenus();
