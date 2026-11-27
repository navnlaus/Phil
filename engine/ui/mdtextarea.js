// A textarea made a Markdown editor, wherever it is (phil's pages; a web page's, through a
// userscript: @require phil:mdtextarea, as phil.mdTextarea(el) and phil.mdTextareas(selector)).
// The textarea stays itself (its value, its form, its page's scripts); above it, a small toolbar:
// bold, italic, code, link, quote, list, and a preview (`render`: Markdown to HTML; phil's).
// Keys: Ctrl+B, Ctrl+I, Ctrl+E (code), Ctrl+K (link), Ctrl+Shift+P (preview); Enter carries a
// list or a quote on (an empty item ends it); Tab, Shift+Tab: lines indented, outdented.
// Each change typed as if by hand (insertText): the textarea's undo has it, its page hears input.

const STYLE = `
.phil-md { display: flex; flex-direction: column; gap: 4px; }
.phil-md-bar { display: flex; flex-wrap: wrap; gap: 2px; align-items: center; }
.phil-md-bar button { all: unset; box-sizing: border-box; min-width: 26px; height: 24px; padding: 0 6px; border-radius: 5px; cursor: pointer;
  font: 600 12.5px/24px system-ui, sans-serif; text-align: center; color: var(--text-dim, #888); }
.phil-md-bar button:hover { background: var(--bg-hover, rgba(127, 127, 127, 0.18)); color: var(--text, inherit); }
.phil-md-bar button.on { background: var(--accent, #3b82f6); color: #fff; }
.phil-md-bar .sep { width: 1px; height: 16px; margin: 0 4px; background: var(--border, rgba(127, 127, 127, 0.35)); }
.phil-md-preview { box-sizing: border-box; overflow: auto; padding: 8px 10px; border: 1px solid var(--border, rgba(127, 127, 127, 0.35));
  border-radius: 6px; background: var(--bg, transparent); color: var(--text, inherit); font: 14px/1.55 system-ui, sans-serif; }
.phil-md-preview > :first-child { margin-top: 0; }
.phil-md-preview > :last-child { margin-bottom: 0; }
`;

// (The textareas made editors: kept here, not marked on them: a page that copies its form (4chan's
// quick reply, its post form's copy) copies a mark, its textarea left without its editor's keys.)
const attached = new WeakSet();

const escapeHtml = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * `textarea` made a Markdown editor (again: nothing). `render(md)`: its HTML (or {html}), for the
 * preview (none: no preview). Its toolbar's put before it. {detach}: as it was.
 */
export function markdownTextarea(textarea, { render = null } = {}) {
  if (attached.has(textarea)) return { detach() {} };
  attached.add(textarea);
  // (A toolbar copied with it (its form copied): none of its buttons do anything: taken away.)
  if (textarea.previousElementSibling?.classList.contains("phil-md")) textarea.previousElementSibling.remove();
  if (textarea.style.display === "none" && textarea.nextElementSibling?.classList.contains("phil-md-preview")) {
    textarea.nextElementSibling.remove();
    textarea.style.display = textarea.dataset.philMdDisplay ?? "";
  }
  const doc = textarea.ownerDocument;
  if (!doc.getElementById("phil-md-style")) {
    const style = doc.createElement("style");
    style.id = "phil-md-style";
    style.textContent = STYLE;
    (doc.head ?? doc.documentElement).append(style);
  }

  // (Its change, as typed: the textarea's undo has it; then the selection where it should be.)
  const replace = (from, to, text, selFrom = from + text.length, selTo = selFrom) => {
    textarea.focus();
    textarea.setSelectionRange(from, to);
    if (!doc.execCommand("insertText", false, text)) {
      textarea.setRangeText(text, from, to, "end");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    }
    textarea.setSelectionRange(selFrom, selTo);
  };
  const wrap = (before, after = before, placeholder = "") => {
    const { selectionStart: a, selectionEnd: b, value } = textarea;
    const inner = value.slice(a, b) || placeholder;
    // (Already wrapped: unwrapped.)
    if (value.slice(a - before.length, a) === before && value.slice(b, b + after.length) === after) {
      return replace(a - before.length, b + after.length, inner, a - before.length, a - before.length + inner.length);
    }
    replace(a, b, before + inner + after, a + before.length, a + before.length + inner.length);
  };
  // (Each selected line given `prefix` (or, all having it, it taken away).)
  const lines = (prefix) => {
    const { selectionStart: a, selectionEnd: b, value } = textarea;
    const start = value.lastIndexOf("\n", a - 1) + 1;
    const end = value.indexOf("\n", b) === -1 ? value.length : value.indexOf("\n", b);
    const block = value.slice(start, end).split("\n");
    const numbered = prefix === "1. ";
    const has = (l) => (numbered ? /^\d+\. /.test(l) : l.startsWith(prefix));
    const all = block.every(has);
    const out = block.map((l, i) => (all ? l.replace(numbered ? /^\d+\. / : prefix, "") : (numbered ? `${i + 1}. ` : prefix) + l)).join("\n");
    replace(start, end, out, start, start + out.length);
  };
  const link = () => {
    const { selectionStart: a, selectionEnd: b, value } = textarea;
    const text = value.slice(a, b);
    if (/^https?:\/\/\S+$/.test(text)) return replace(a, b, `[](${text})`, a + 1, a + 1); // (an address: its text asked for)
    replace(a, b, `[${text || "text"}](https://)`, a + text.length + 3 + (text ? 0 : 4), a + text.length + 11 + (text ? 0 : 4));
  };

  const actions = {
    bold: () => wrap("**", "**", "bold"),
    italic: () => wrap("*", "*", "italic"),
    code: () => (textarea.value.slice(textarea.selectionStart, textarea.selectionEnd).includes("\n") ? wrap("```\n", "\n```") : wrap("`", "`", "code")),
    link,
    quote: () => lines("> "),
    list: () => lines("- "),
    numbered: () => lines("1. "),
    preview: () => togglePreview(),
  };

  // The toolbar, before it.
  const box = doc.createElement("div");
  box.className = "phil-md";
  const bar = doc.createElement("div");
  bar.className = "phil-md-bar";
  const buttons = [
    ["bold", "B", "Bold (Ctrl+B)"], ["italic", "I", "Italic (Ctrl+I)"], ["code", "</>", "Code (Ctrl+E)"], ["link", "Link", "Link (Ctrl+K)"],
    null, ["quote", "❝", "Quote"], ["list", "•", "List"], ["numbered", "1.", "Numbered list"],
    ...(render ? [null, ["preview", "Preview", "Preview (Ctrl+Shift+P)"]] : []),
  ];
  for (const b of buttons) {
    if (!b) {
      bar.append(Object.assign(doc.createElement("span"), { className: "sep" }));
      continue;
    }
    const el = doc.createElement("button");
    el.type = "button";
    el.textContent = b[1];
    el.title = b[2];
    el.dataset.act = b[0];
    if (b[0] === "italic") el.style.fontStyle = "italic";
    el.addEventListener("mousedown", (e) => e.preventDefault()); // (the textarea keeps its selection)
    el.addEventListener("click", (e) => (e.preventDefault(), e.stopPropagation(), actions[b[0]]()));
    bar.append(el);
  }
  textarea.before(box);
  box.append(bar);

  // The preview: in its place, as tall as it was.
  let preview = null;
  const togglePreview = () => {
    const btn = bar.querySelector('[data-act="preview"]');
    if (preview) {
      preview.remove();
      preview = null;
      textarea.style.display = textarea.dataset.philMdDisplay ?? "";
      btn?.classList.remove("on");
      return textarea.focus();
    }
    preview = doc.createElement("div");
    preview.className = "phil-md-preview markdown";
    const r = render(textarea.value);
    preview.innerHTML = typeof r === "string" ? r : r?.html ?? escapeHtml(textarea.value);
    preview.style.minHeight = `${textarea.offsetHeight}px`;
    preview.style.width = `${textarea.offsetWidth}px`;
    textarea.dataset.philMdDisplay = textarea.style.display;
    textarea.style.display = "none";
    textarea.after(preview);
    btn?.classList.add("on");
  };

  const onKey = (e) => {
    const ctrl = e.ctrlKey || e.metaKey, k = e.key.toLowerCase();
    if (ctrl && !e.altKey) {
      const act = e.shiftKey ? { p: "preview" }[k] : { b: "bold", i: "italic", e: "code", k: "link" }[k];
      if (act && actions[act] && (act !== "preview" || render)) {
        e.preventDefault();
        e.stopPropagation();
        return actions[act]();
      }
    }
    const { selectionStart: a, selectionEnd: b, value } = textarea;
    // Enter in a list or a quote: carried on; on an empty item: it ends.
    if (e.key === "Enter" && !e.shiftKey && !ctrl && !e.altKey && a === b) {
      const start = value.lastIndexOf("\n", a - 1) + 1;
      const line = value.slice(start, a);
      const m = /^(\s*)([-*+] |(\d+)\. |> )/.exec(line);
      if (!m) return;
      e.preventDefault();
      if (line.length === m[0].length) return replace(start, a, ""); // (an empty item: the list ends)
      const next = m[3] ? `${m[1]}${Number(m[3]) + 1}. ` : m[1] + m[2];
      return replace(a, b, `\n${next}`);
    }
    // Tab, Shift+Tab: the lines selected (or the one it's in, in a list) indented, outdented.
    if (e.key === "Tab" && !ctrl && !e.altKey) {
      const start = value.lastIndexOf("\n", a - 1) + 1;
      const inList = /^\s*([-*+] |\d+\. )/.test(value.slice(start));
      if (a === b && !inList && !e.shiftKey) return; // (a Tab in text: as it is, focus moving on)
      e.preventDefault();
      const end = value.indexOf("\n", b) === -1 ? value.length : value.indexOf("\n", b);
      const out = value.slice(start, end).split("\n").map((l) => (e.shiftKey ? l.replace(/^( {1,2}|\t)/, "") : `  ${l}`)).join("\n");
      replace(start, end, out, start, start + out.length);
    }
  };
  textarea.addEventListener("keydown", onKey);

  return {
    detach() {
      textarea.removeEventListener("keydown", onKey);
      if (preview) togglePreview();
      box.remove();
      attached.delete(textarea);
    },
  };
}

/** Every textarea matching `selector` made one, now and as they come (a page's, added later). */
export function markdownTextareas(selector, options = {}, root = document) {
  const attach = (scope) => scope.querySelectorAll?.(selector).forEach((t) => t instanceof HTMLTextAreaElement && markdownTextarea(t, options));
  attach(root);
  const observer = new MutationObserver((changes) => {
    for (const c of changes) for (const n of c.addedNodes) if (n.nodeType === 1) (n instanceof HTMLTextAreaElement && n.matches(selector) ? markdownTextarea(n, options) : attach(n));
  });
  observer.observe(root.body ?? root, { childList: true, subtree: true });
  return observer;
}
