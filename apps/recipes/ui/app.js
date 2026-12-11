// recipes: the recipes (../store.js), a list of them and one shown: its
// ingredients scaled (⅛ to 2×, or any amount typed: 1.5) and in metric or as
// written (ingredients.js), its steps (Markdown). A new one, or one changed:
// its ingredients pasted in, shown beside them as they're read; its steps
// edited as they read (markdown.js, as textedit edits Markdown: a web page's
// pasted in made Markdown), or as their Markdown. On the phone too (phil's app: its
// Recipes, from phil's link).
import { ask, closeWindow, embedded, onCloseRequest, onWindowClose, ready, tooltips, unsaved } from "../engine/ui/kit.js";
import { render as renderMarkdown, safe, toMarkdown } from "../engine/ui/markdown.js";
import { celsius, html, parse, plain, show } from "./ingredients.js";

tooltips();

const $ = (sel, root = document) => root.querySelector(sel);
const put = (el, prop, value) => el[prop] !== value && (el[prop] = value);
const form = $(".rc-form");

const state = { recipes: [], shown: null, editing: null, filter: "", scale: 1, metric: false };

async function api(path, options) {
  const res = await fetch(path, options);
  if (!res.ok) throw new Error((await res.text().then((t) => { try { return JSON.parse(t).error ?? t; } catch { return t; } })) || res.statusText);
  return res.json();
}

// Keeps `box`'s children in step with `items` by key (phil's keyed(): reused, moved only when out of place).
function keyed(box, items, { key, make, show: update }) {
  const old = new Map([...box.children].map((el) => [el.dataset.key, el]));
  let prev = null;
  for (const item of items) {
    const k = String(key(item));
    let el = old.get(k);
    if (el) old.delete(k);
    else (el = make(item)), (el.dataset.key = k);
    update(el, item);
    const next = prev ? prev.nextElementSibling : box.firstElementChild;
    if (next !== el) box.insertBefore(el, next);
    prev = el;
  }
  for (const el of old.values()) el.remove();
}

// ---------------------------------------------------------------- the list

const matches = (r, q) => !q || r.name.toLowerCase().includes(q) || r.ingredients.some((i) => plain(i.item ?? i.heading).toLowerCase().includes(q));

function renderList() {
  const q = state.filter.trim().toLowerCase();
  const list = state.recipes.filter((r) => matches(r, q));
  const box = $(".rc-list");
  keyed(box, list.length ? list : [{ none: true }], {
    key: (r) => (r.none ? "-none" : r.id),
    make: (r) => {
      if (r.none) return Object.assign(document.createElement("p"), { className: "none" });
      const b = document.createElement("button");
      b.type = "button";
      b.append(Object.assign(document.createElement("span"), { className: "n" }), Object.assign(document.createElement("span"), { className: "s" }));
      b.onclick = () => showRecipe(b.recipe.id);
      return b;
    },
    show: (el, r) => {
      if (r.none) return put(el, "textContent", state.recipes.length ? "None found" : "No recipes yet");
      el.recipe = r;
      put(el.firstChild, "textContent", r.name);
      put(el.lastChild, "textContent", [r.servings && `Serves ${r.servings}`, `${r.ingredients.filter((i) => i.heading == null).length} ingredients`].filter(Boolean).join(" · "));
      el.classList.toggle("here", r.id === state.shown && !state.editing);
    },
  });
}

// ---------------------------------------------------------------- one recipe

async function showRecipe(id) {
  if (state.editing && !(await leaveForm())) return;
  state.shown = id;
  render();
}

// "4" → "2" at half; "12 pancakes" → "6 pancakes".
const scaledServings = (s, scale) => (scale === 1 || !s ? s : s.replace(/^(\d+(?:[.,]\d+)?)/, (n) => String(Math.round(Number(n.replace(",", ".")) * scale * 10) / 10)));

function renderRecipe() {
  const r = state.recipes.find((x) => x.id === state.shown);
  $(".rc-recipe").hidden = !r || !!state.editing;
  if (!r || state.editing) return;
  put($(".rc-name"), "textContent", r.name);
  const meta = $(".rc-meta");
  const serves = r.servings ? `Serves ${scaledServings(r.servings, state.scale)}${state.scale !== 1 ? ` (${r.servings} as written)` : ""}` : "";
  const from = r.source ? `<a href="${r.source.replace(/"/g, "&quot;")}">${r.source.replace(/^https?:\/\/(www\.)?/, "").replace(/[/?#].*$/, "").replace(/[<&]/g, "")}</a>` : "";
  const metaHtml = [serves.replace(/[<&]/g, ""), from].filter(Boolean).join(" · ");
  put(meta, "innerHTML", metaHtml);
  meta.hidden = !metaHtml;
  const chip = [...$(".rc-scale").children].find((b) => Number(b.dataset.scale) === state.scale);
  for (const b of $(".rc-scale").children) b.classList.toggle("here", b === chip);
  $(".rc-scale-input").classList.toggle("here", !chip);
  for (const b of $(".rc-units").children) b.classList.toggle("here", (b.dataset.metric === "1") === state.metric);
  keyed($(".rc-ingredients"), r.ingredients.map((ing, i) => ({ ing, i })), {
    key: ({ ing, i }) => `${i}:${ing.line}`,
    make: () => document.createElement("li"),
    show: (li, { ing }) => {
      const s = show(ing, { scale: state.scale, toMetric: state.metric });
      li.className = s.heading != null ? "sub" : s.converted ? "converted" : "";
      li.title = s.converted || state.scale !== 1 ? ing.line : "";
      const h = s.heading != null ? escapeHtml(s.heading)
        : `<span class="q">${escapeHtml(s.amount)}${s.unit ? `<span class="u">${escapeHtml(s.unit)}</span>` : ""}</span><span>${html(s.item)}</span>`;
      put(li, "innerHTML", h);
    },
  });
  $(".rc-ingredients-head").hidden = !r.ingredients.length;
  const steps = r.steps ? renderMarkdown(state.metric ? celsius(r.steps) : r.steps).html : "";
  put($(".rc-steps"), "innerHTML", steps);
  $(".rc-steps").hidden = $(".rc-steps-head").hidden = !steps;
}

const escapeHtml = (t) => String(t).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

function render() {
  renderList();
  renderRecipe();
  form.hidden = !state.editing;
  const empty = !state.editing && !state.recipes.some((r) => r.id === state.shown);
  $(".rc-empty").hidden = !empty;
  if (empty) put($(".rc-empty"), "innerHTML", state.recipes.length ? "Pick a recipe." : "No recipes yet.<br>“New recipe” adds one: its ingredients pasted in, as they're written.");
}

for (const b of $(".rc-scale").children) {
  b.onclick = () => {
    state.scale = Number(b.dataset.scale);
    $(".rc-scale-input").value = "";
    $(".rc-scale-input").classList.remove("bad");
    renderRecipe();
  };
}
// Any amount: 1.5 (or 1,5) is one and a half; empty: as written.
$(".rc-scale-input").addEventListener("input", (e) => {
  const text = e.target.value.trim(), n = Number(text.replace(",", "."));
  const ok = !text || (Number.isFinite(n) && n > 0 && n <= 100);
  e.target.classList.toggle("bad", !ok);
  if (!ok) return;
  state.scale = text ? n : 1;
  renderRecipe();
});
for (const b of $(".rc-units").children) {
  b.onclick = () => {
    state.metric = b.dataset.metric === "1";
    renderRecipe();
    api("api/view", { method: "PUT", body: JSON.stringify({ metric: state.metric }) }).catch(() => {});
  };
}

// Links (an ingredient's, where it's from): in the browser.
document.addEventListener("click", (e) => {
  const a = e.target.closest("a[href]");
  if (!a || !/^https?:/.test(a.href)) return;
  e.preventDefault();
  api("api/open-url", { method: "POST", body: JSON.stringify({ url: a.href }) }).catch((err) => alert(err.message));
});

$(".rc-edit").onclick = () => edit(state.recipes.find((r) => r.id === state.shown));
$(".rc-delete").onclick = async () => {
  const r = state.recipes.find((x) => x.id === state.shown);
  if (!r || !(await ask(`Delete ${r.name}?`, { ok: "Delete" }))) return;
  await api(`api/recipes?id=${encodeURIComponent(r.id)}`, { method: "DELETE" }).catch((err) => alert(err.message));
  state.recipes = state.recipes.filter((x) => x.id !== r.id);
  state.shown = null;
  render();
};

// ---------------------------------------------------------------- adding, changing

// `r`: the one changed; none: a new one.
async function edit(r = null) {
  if (state.editing && !(await leaveForm())) return;
  state.editing = { id: r?.id ?? null };
  form.elements.name.value = r?.name ?? "";
  form.elements.servings.value = r?.servings ?? "";
  form.elements.source.value = r?.source ?? "";
  form.elements.text.value = r?.text ?? "";
  loadSteps(r?.steps ?? "");
  state.editing.was = formData();
  render();
  showRead();
  form.elements.name.focus();
}

const formData = () => (flushSteps(), Object.fromEntries(["name", "servings", "source", "text", "steps"].map((k) => [k, form.elements[k].value])));
const formChanged = () => state.editing && JSON.stringify(formData()) !== JSON.stringify(state.editing.was);
// (Said to the engine a moment after it's typed in: not restarted or stopped over a recipe half written.)
let formTold = 0;
form.addEventListener("input", () => (clearTimeout(formTold), (formTold = setTimeout(() => unsaved(!!formChanged()), 500))));

// Leaving the form: asked first, with changes.
async function leaveForm() {
  if (formChanged() && !(await ask("Leave without saving the recipe?", { ok: "Leave" }))) return false;
  state.editing = null;
  unsaved(false);
  return true;
}

// The ingredients as they're read, beside them.
function showRead() {
  const rows = parse(form.elements.text.value);
  keyed($(".rc-read tbody"), rows.map((ing, i) => ({ ing, i })), {
    key: ({ ing, i }) => `${i}:${ing.line}`,
    make: () => document.createElement("tr"),
    show: (tr, { ing }) => {
      tr.className = ing.heading != null ? "sub" : ing.amount == null ? "plain" : "";
      const s = show(ing);
      put(tr, "innerHTML", ing.heading != null ? `<td colspan="3">${escapeHtml(ing.heading)}</td>`
        : `<td class="q">${escapeHtml(s.amount)}</td><td class="u">${escapeHtml(s.unit)}</td><td class="i">${html(s.item)}</td>`);
    },
  });
  $(".rc-read").hidden = !rows.length;
}
form.elements.text.addEventListener("input", showRead);

// ---------------------------------------------------------------- the steps, edited as they read

const stepsEl = $(".rc-steps-edit"), stepsText = form.elements.steps;
const steps = { mode: "view", blocks: [], edited: false }; // blocks: the Markdown's, as rendered (toMarkdown keeps the unedited ones' source)

function loadSteps(md) {
  stepsText.value = md;
  showStepsView();
}

function showStepsView() {
  const { html, blocks } = renderMarkdown(stepsText.value);
  stepsEl.innerHTML = stepsText.value.trim() ? html : "";
  Object.assign(steps, { mode: "view", blocks, edited: false });
  stepsEl.hidden = false;
  stepsText.hidden = true;
  showStepsMode();
}

function showStepsCode() {
  flushSteps();
  steps.mode = "code";
  stepsEl.hidden = true;
  stepsText.hidden = false;
  showStepsMode();
}

// What was edited as it reads, into the Markdown.
function flushSteps() {
  if (steps.mode !== "view" || !steps.edited) return;
  const md = toMarkdown(stepsEl, steps.blocks);
  stepsText.value = md.trim() ? md : "";
  steps.blocks = renderMarkdown(stepsText.value).blocks;
  steps.edited = false;
}

function showStepsMode() {
  for (const b of $(".rc-steps-mode").children) b.classList.toggle("here", b.dataset.mode === steps.mode);
}
for (const b of $(".rc-steps-mode").children) b.onclick = () => b.dataset.mode !== steps.mode && (b.dataset.mode === "view" ? showStepsView() : showStepsCode());

document.execCommand("defaultParagraphSeparator", false, "p");
stepsEl.addEventListener("input", () => (steps.edited = true));

// Pasted: a web page's (its HTML, only what shows: markdown.js's safe()), or text, read as Markdown
// ("* In a large bowl…" a list). HTML that's only lines (an editor's) with Markdown in them: the Markdown.
stepsEl.addEventListener("paste", (e) => {
  e.preventDefault();
  const pastedHtml = e.clipboardData.getData("text/html"), text = e.clipboardData.getData("text/plain");
  const structured = /<(ul|ol|li|h[1-6]|p|strong|b|em|i|a|table|blockquote|br)\b/i.test(pastedHtml);
  const markdownish = /^\s*([-*+]\s|\d+[.)]\s|#{1,6}\s|>\s)/m.test(text);
  const html = pastedHtml && (structured || !markdownish) ? safe(pastedHtml.replace(/<!--[\s\S]*?-->/g, "")) : renderMarkdown(text).html;
  insertBlocks(html.replace(/\sdata-(block|made)="[^"]*"/g, ""));
  steps.edited = true;
});

// Blocks pasted (paragraphs, lists, headings): beside the block the caret's in, not inside it (a heading
// in a list item, a list in a list); a few words: where the caret is. Through the browser's own
// insertHTML, so Ctrl+Z takes the paste back: with the caret put between the blocks (after the block at
// its end, before it at its start; after a list, wherever in it), or, inside a paragraph, the paragraph
// replaced by its part before the caret, what's pasted, and its part after.
function insertBlocks(html) {
  const box = document.createElement("div");
  box.innerHTML = html;
  const sel = getSelection();
  const blocks = [...box.children].some((c) => /^(P|UL|OL|H[1-6]|BLOCKQUOTE|PRE|TABLE|HR|DIV|DL)$/.test(c.tagName));
  if (!blocks || !sel.rangeCount || !stepsEl.contains(sel.anchorNode)) return document.execCommand("insertHTML", false, html);
  if (!sel.isCollapsed) document.execCommand("delete"); // (what's selected: replaced, as a paste does)
  const caret = sel.getRangeAt(0);
  let top = caret.startContainer;
  while (top && top.parentNode !== stepsEl && top !== stepsEl) top = top.parentNode;
  if (!top || top === stepsEl || top.nodeType !== Node.ELEMENT_NODE) return document.execCommand("insertHTML", false, html);
  const part = (start) => { // the block's part before (or after) the caret, as HTML; "" when there's no text in it
    const r = document.createRange();
    if (start) r.setStartBefore(top), r.setEnd(caret.startContainer, caret.startOffset);
    else r.setStart(caret.startContainer, caret.startOffset), r.setEndAfter(top);
    const holder = document.createElement("div");
    holder.append(r.cloneContents());
    return holder.textContent.trim() ? holder.innerHTML : "";
  };
  const before = part(true), after = part(false);
  const at = document.createRange();
  if (before && after && !/^(UL|OL|TABLE|PRE)$/.test(top.tagName)) { // inside a paragraph (a heading, a quote): split there
    at.setStartBefore(top);
    at.setEndAfter(top);
    html = before + html + after;
  } else if (!before && after) at.setStartBefore(top); // at its start: before it
  else at.setStartAfter(top); // at its end (or in a list): after it
  sel.removeAllRanges();
  sel.addRange(at);
  document.execCommand("insertHTML", false, html);
}

// Typing a block's Markdown at its start, then a space: that block (as textedit does).
stepsEl.addEventListener("keydown", (e) => {
  const ctrl = e.ctrlKey || e.metaKey, k = e.key.toLowerCase();
  if (ctrl && k === "b") document.execCommand("bold");
  else if (ctrl && k === "i") document.execCommand("italic");
  else if (e.key === " " && !ctrl && markdownShortcut()) { /* done */ }
  else return;
  e.preventDefault();
  steps.edited = true;
});
function markdownShortcut() {
  const sel = getSelection();
  if (!sel.isCollapsed || sel.anchorNode?.nodeType !== Node.TEXT_NODE) return false;
  const block = sel.anchorNode.parentElement.closest("p, div, h1, h2, h3, h4, h5, h6, li");
  if (!block || !stepsEl.contains(block) || block.closest("pre")) return false;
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
  return true;
}

form.onsubmit = async (e) => {
  e.preventDefault();
  const { id } = state.editing;
  let saved;
  try {
    saved = await api(id ? `api/recipes?id=${encodeURIComponent(id)}` : "api/recipes", { method: id ? "PUT" : "POST", body: JSON.stringify(formData()) });
  } catch (err) {
    return alert(`Couldn't save: ${err.message}`);
  }
  state.recipes = [...state.recipes.filter((r) => r.id !== saved.id), saved].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
  state.editing = null;
  unsaved(false);
  state.shown = saved.id;
  render();
};
$(".rc-cancel").onclick = async () => (await leaveForm()) && render();
$(".rc-new").onclick = () => edit();

$(".rc-filter").addEventListener("input", (e) => {
  state.filter = e.target.value;
  renderList();
});

// ---------------------------------------------------------------- keys, closing

async function close() {
  if (state.editing && !(await leaveForm())) return;
  closeWindow();
}

document.addEventListener("keydown", async (e) => {
  const typing = e.target.closest("input, textarea, [contenteditable]");
  if (e.key === "Escape") {
    if (typing === $(".rc-filter") && state.filter) return;
    e.preventDefault();
    if (state.editing) (await leaveForm()) && render();
    else if (embedded) close();
  } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s" && state.editing) {
    e.preventDefault();
    form.requestSubmit();
  } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "n") {
    e.preventDefault();
    edit();
  } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
    e.preventDefault();
    $(".rc-filter").focus();
  } else if (!typing && e.key.toLowerCase() === "e" && state.shown && !state.editing) {
    e.preventDefault();
    edit(state.recipes.find((r) => r.id === state.shown));
  }
});
onCloseRequest(close);
onWindowClose(close);
$(".close").onclick = close;

(async () => {
  const [view, { recipes }] = await Promise.all([api("api/view").catch(() => ({})), api("api/recipes").catch(() => ({ recipes: [] }))]);
  state.metric = !!view.metric;
  state.recipes = recipes;
  state.shown = recipes[0]?.id ?? null;
  render();
  ready();
})();
