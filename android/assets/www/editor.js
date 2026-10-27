// The light phil's text editor: a text file, the phone's or the PC's, edited
// over the folder, as textedit edits it on the PC: Markdown shown as it reads
// and edited so (markdown.js, textedit's: only the blocks edited are written
// anew), or as its code; anything else, as text. Read through Serve
// (/phone/text, /pc/text: its encoding, BOM and line breaks kept when it's
// saved), saved through the app (Phil.saveText: the page's requests carry no
// body); not over a newer one without asking. Back (or ×) closes it, asking
// first when there are changes.
import { render as renderMarkdown, toMarkdown } from "./markdown.js";

const $ = (s) => document.querySelector(s);
const ed = $("#editor"), ta = $("#ed-text"), md = $("#ed-md");

// What's edited as text: by its name (else, a long press's "Edit as text").
const TEXT = new Set(("txt text md markdown mdown mkd rst org adoc tex log csv tsv json jsonc json5 ndjson yaml yml toml ini cfg conf config env " +
  "properties xml html htm xhtml svg css scss sass less js mjs cjs jsx ts tsx vue svelte sh bash zsh fish ps1 bat cmd py rb pl php lua java kt " +
  "kts gradle c h cc cpp cxx hpp hh cs go rs swift dart scala clj ex exs erl hs ml sql graphql gql proto srt vtt sub ass m3u m3u8 pls cue nfo " +
  "diff patch gitignore gitattributes editorconfig dockerfile makefile cmake lock").split(" "));
const NAMES = new Set(["readme", "license", "licence", "changelog", "makefile", "dockerfile", "todo", "authors", "copying", "notes"]);
const isMarkdown = (name) => /\.(md|markdown|mdown|mkd)$/i.test(name);

const doc = {
  side: "phone", path: null, name: "", mtime: null, saved: "", eol: "\n", encoding: "utf-8", bom: false,
  markdown: false, mode: "code", blocks: [], viewEdited: false, document: null, // (a document, the PC's: its Markdown, read-only)
  open: false, pushed: false, saving: false,
};

// ---------------------------------------------------------------- the app's answers

const waiting = new Map();
let nextId = 1;
globalThis.philCallback = (id, value) => {
  const done = waiting.get(id);
  waiting.delete(id);
  done?.(value);
};
const ask = (method, ...args) => new Promise((resolve) => {
  if (!globalThis.Phil?.[method]) return resolve({ error: "Not in the app", status: 0 });
  const id = `ed${nextId++}`;
  waiting.set(id, resolve);
  globalThis.Phil[method](id, ...args);
});

// ---------------------------------------------------------------- opening, saving, closing

async function open(side, e) {
  let file;
  try {
    const res = await fetch(`/${side}/text?path=${encodeURIComponent(e.path)}`);
    file = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(file.error ?? `${res.status}`);
  } catch (err) {
    return globalThis.philFiles?.toast(`Can't open ${e.name}: ${err.message}`);
  }
  // The text box turns \r\n into \n: compared as that, saved with \r\n again.
  const text = file.text ?? "";
  Object.assign(doc, {
    side, path: file.path ?? e.path, name: e.name, mtime: file.mtime ?? null, saved: text.replace(/\r\n?/g, "\n"), eol: text.includes("\r\n") ? "\r\n" : "\n",
    encoding: file.encoding ?? "utf-8", bom: !!file.bom, document: file.document ?? null, viewEdited: false,
  });
  doc.markdown = !!doc.document || isMarkdown(doc.name);
  ta.value = doc.saved;
  ta.readOnly = !!doc.document;
  md.contentEditable = doc.document ? "false" : "true";
  $("#ed-save").hidden = !!doc.document;
  $("#ed-note").textContent = doc.document ? `${doc.document}, read-only` : "";
  $("#ed-switch").hidden = !doc.markdown;
  ed.hidden = false;
  document.body.classList.add("editing");
  if (!doc.open) {
    history.pushState({ ...history.state, editing: true }, "");
    doc.pushed = true;
  }
  doc.open = true;
  if (doc.markdown) showView();
  else showCode();
  ta.scrollTop = md.scrollTop = 0;
  showFile();
}

async function save({ force = false } = {}) {
  if (doc.document || doc.saving) return false;
  flushView();
  const text = ta.value;
  doc.saving = true;
  $("#ed-save").disabled = true;
  const body = { path: doc.path, text: doc.eol === "\n" ? text : text.replaceAll("\n", doc.eol), mtime: doc.mtime, encoding: doc.encoding, bom: doc.bom, force };
  const r = await ask("saveText", doc.side, JSON.stringify(body));
  doc.saving = false;
  $("#ed-save").disabled = false;
  if (r?.error) {
    if (r.status === 409 && !force && confirm(`${r.error}\n\nOverwrite it with what's here?`)) return save({ force: true });
    if (r.status !== 409) alert(`Couldn't save: ${r.error}`);
    return false;
  }
  Object.assign(doc, { mtime: r.mtime ?? doc.mtime, saved: text });
  showFile();
  globalThis.philFiles?.toast(`Saved ${doc.name}`);
  globalThis.philFiles?.reread(); // (its size and date, as they are now)
  return true;
}

const isDirty = () => !doc.document && ((doc.mode === "view" && doc.viewEdited) || ta.value !== doc.saved);

// Closed (asked first, with changes); `back`: its history entry gone too.
function close({ back = true } = {}) {
  if (!doc.open) return true;
  if (isDirty() && !confirm(`Close ${doc.name} without saving the changes?`)) return false;
  doc.open = false;
  ed.hidden = true;
  document.body.classList.remove("editing");
  ta.value = "";
  md.replaceChildren();
  document.activeElement?.blur();
  if (back && doc.pushed) history.back();
  doc.pushed = false;
  return true;
}

// Back: closed, unless the changes are to stay (then its entry, again).
addEventListener("popstate", () => {
  if (!doc.open || !doc.pushed) return;
  doc.pushed = false;
  if (!close({ back: false })) {
    history.pushState({ ...history.state, editing: true }, "");
    doc.pushed = true;
  }
});

function showFile() {
  $("#ed-name").textContent = doc.name;
  $("#ed-dirty").hidden = !isDirty();
  $("#ed-save").classList.toggle("ready", isDirty());
}

// ---------------------------------------------------------------- Markdown: as it reads, or its code

// A picture's path, beside the file: shown from where the file is.
function resolveImage(src) {
  if (/^[a-z][\w+.-]*:/i.test(src)) return src;
  const dir = doc.path.slice(0, doc.path.lastIndexOf("/"));
  const path = decodeURIComponent(new URL(src, `file://${dir}/`).pathname);
  return `/${doc.side}/file?path=${encodeURIComponent(path)}`;
}

function showView() {
  const { html, blocks } = renderMarkdown(ta.value, { resolve: resolveImage });
  md.innerHTML = html;
  Object.assign(doc, { blocks, viewEdited: false, mode: "view" });
  ta.hidden = true;
  md.hidden = false;
  $("#ed-tools").hidden = !!doc.document;
  showSwitch();
}

function showCode() {
  flushView();
  doc.mode = "code";
  md.hidden = true;
  ta.hidden = false;
  $("#ed-tools").hidden = true;
  showSwitch();
}

// What was edited in the view, into the text.
function flushView() {
  if (doc.mode !== "view" || !doc.viewEdited) return;
  const text = toMarkdown(md, doc.blocks);
  doc.viewEdited = false;
  if (text === ta.value) return;
  ta.value = text;
  doc.blocks = renderMarkdown(text, { resolve: resolveImage }).blocks; // (the view now stands for this text)
}

function showSwitch() {
  for (const b of $("#ed-switch").children) b.classList.toggle("here", b.dataset.mode === doc.mode);
}

for (const b of $("#ed-switch").children) b.onclick = () => b.dataset.mode !== doc.mode && (b.dataset.mode === "view" ? showView() : showCode());

document.execCommand("defaultParagraphSeparator", false, "p");

md.addEventListener("input", () => {
  doc.viewEdited = true;
  showFile();
});
// A checkbox's state lives in its attribute, so the edit shows in the HTML.
md.addEventListener("change", (e) => {
  if (e.target.type !== "checkbox") return;
  e.target.toggleAttribute("checked", e.target.checked);
  doc.viewEdited = true;
  showFile();
});
md.addEventListener("click", (e) => e.target.closest("a") && e.preventDefault());
md.addEventListener("paste", (e) => { // as plain text
  e.preventDefault();
  document.execCommand("insertText", false, e.clipboardData.getData("text/plain"));
});
// Typing a block's Markdown at its start, then a space: that block ("# " a
// heading, "- " a list, "1. " a numbered one, "> " a quote). (A phone's
// keyboard sends the space as input, not as a key: looked at after it.)
md.addEventListener("beforeinput", (e) => {
  if (e.inputType !== "insertText" || e.data !== " ") return;
  if (markdownShortcut()) e.preventDefault();
});
function markdownShortcut() {
  const sel = getSelection();
  if (!sel.isCollapsed || sel.anchorNode?.nodeType !== Node.TEXT_NODE) return false;
  const block = sel.anchorNode.parentElement.closest("p, div, h1, h2, h3, h4, h5, h6, li");
  if (!block || !md.contains(block) || block.closest("pre")) return false;
  const range = document.createRange();
  range.setStart(block, 0);
  range.setEnd(sel.anchorNode, sel.anchorOffset);
  const before = range.toString();
  let command;
  if (/^#{1,6}$/.test(before)) command = ["formatBlock", `h${before.length}`];
  else if (/^[-*+]$/.test(before) && block.tagName !== "LI") command = ["insertUnorderedList"];
  else if (/^\d+[.)]$/.test(before) && block.tagName !== "LI") command = ["insertOrderedList"];
  else if (before === ">") command = ["formatBlock", "blockquote"];
  else return false;
  sel.removeAllRanges();
  sel.addRange(range);
  document.execCommand("delete");
  document.execCommand(command[0], false, command[1]);
  doc.viewEdited = true;
  showFile();
  return true;
}

// The tools over the keyboard (no Ctrl+B on a phone): the block it's in, bold, italic, ...
function blockNow() {
  const node = getSelection().anchorNode;
  const el = node && (node.nodeType === Node.TEXT_NODE ? node.parentElement : node);
  return el && md.contains(el) ? el.closest("h1, h2, h3, h4, h5, h6, p, blockquote, pre, li") : null;
}
const TOOLS = {
  heading() { // paragraph → # → ## → ### → paragraph
    const tag = blockNow()?.tagName ?? "P";
    const next = { H1: "h2", H2: "h3", H3: "p" }[tag] ?? "h1";
    document.execCommand("formatBlock", false, next);
  },
  bold: () => document.execCommand("bold"),
  italic: () => document.execCommand("italic"),
  strike: () => document.execCommand("strikeThrough"),
  list: () => document.execCommand("insertUnorderedList"),
  numbered: () => document.execCommand("insertOrderedList"),
  quote: () => document.execCommand("formatBlock", false, blockNow()?.closest("blockquote") ? "p" : "blockquote"),
  link() {
    const range = getSelection().rangeCount ? getSelection().getRangeAt(0) : null;
    const url = prompt("Link to", "https://");
    if (!url || url === "https://" || !range) return;
    getSelection().removeAllRanges();
    getSelection().addRange(range);
    if (range.collapsed) document.execCommand("insertHTML", false, `<a href="${url.replace(/[&"<>]/g, (c) => `&#${c.charCodeAt(0)};`)}">${url.replace(/[&<>]/g, (c) => `&#${c.charCodeAt(0)};`)}</a>`);
    else document.execCommand("createLink", false, url);
  },
};
for (const b of $("#ed-tools").children) {
  b.onpointerdown = (e) => e.preventDefault(); // (the text keeps the keyboard and the selection)
  b.onclick = () => {
    if (!md.contains(getSelection().anchorNode)) md.focus();
    TOOLS[b.dataset.tool]?.();
    doc.viewEdited = true;
    showFile();
  };
}

ta.addEventListener("input", showFile);
$("#ed-close").onclick = () => close();
$("#ed-save").onclick = () => save();

globalThis.philEditor = {
  open,
  isText: (name) => {
    const lower = name.toLowerCase(), dot = lower.lastIndexOf(".");
    return TEXT.has(dot >= 0 ? lower.slice(dot + 1) : "") || NAMES.has(dot > 0 ? lower.slice(0, dot) : lower);
  },
  isOpen: () => doc.open,
};
