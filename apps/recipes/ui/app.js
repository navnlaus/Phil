// recipes: the recipes (../store.js), a list of them and one shown: its
// ingredients scaled (½ to 3×) and in metric or as written (ingredients.js),
// its steps (Markdown). A new one, or one changed: its ingredients pasted in,
// shown beside them as they're read. On the phone too (phil's app: its
// Recipes, from phil's link).
import { closeWindow, embedded, onCloseRequest, ready, tooltips } from "../engine/ui/kit.js";
import { render as renderMarkdown } from "../engine/ui/markdown.js";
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

function showRecipe(id) {
  if (state.editing && !leaveForm()) return;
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
  for (const b of $(".rc-scale").children) b.classList.toggle("here", Number(b.dataset.scale) === state.scale);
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
    renderRecipe();
  };
}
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
  if (!r || !confirm(`Delete ${r.name}?`)) return;
  await api(`api/recipes?id=${encodeURIComponent(r.id)}`, { method: "DELETE" }).catch((err) => alert(err.message));
  state.recipes = state.recipes.filter((x) => x.id !== r.id);
  state.shown = null;
  render();
};

// ---------------------------------------------------------------- adding, changing

// `r`: the one changed; none: a new one.
function edit(r = null) {
  if (state.editing && !leaveForm()) return;
  state.editing = { id: r?.id ?? null };
  form.elements.name.value = r?.name ?? "";
  form.elements.servings.value = r?.servings ?? "";
  form.elements.source.value = r?.source ?? "";
  form.elements.text.value = r?.text ?? "";
  form.elements.steps.value = r?.steps ?? "";
  state.editing.was = formData();
  render();
  showRead();
  form.elements.name.focus();
}

const formData = () => Object.fromEntries(["name", "servings", "source", "text", "steps"].map((k) => [k, form.elements[k].value]));
const formChanged = () => state.editing && JSON.stringify(formData()) !== JSON.stringify(state.editing.was);

// Leaving the form: asked first, with changes.
function leaveForm() {
  if (formChanged() && !confirm("Leave without saving the recipe?")) return false;
  state.editing = null;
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
  state.shown = saved.id;
  render();
};
$(".rc-cancel").onclick = () => leaveForm() && render();
$(".rc-new").onclick = () => edit();

$(".rc-filter").addEventListener("input", (e) => {
  state.filter = e.target.value;
  renderList();
});

// ---------------------------------------------------------------- keys, closing

function close() {
  if (state.editing && !leaveForm()) return;
  closeWindow();
}

document.addEventListener("keydown", (e) => {
  const typing = e.target.closest("input, textarea");
  if (e.key === "Escape") {
    if (typing === $(".rc-filter") && state.filter) return;
    e.preventDefault();
    if (state.editing) leaveForm() && render();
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
$(".close").onclick = close;

(async () => {
  const [view, { recipes }] = await Promise.all([api("api/view").catch(() => ({})), api("api/recipes").catch(() => ({ recipes: [] }))]);
  state.metric = !!view.metric;
  state.recipes = recipes;
  state.shown = recipes[0]?.id ?? null;
  render();
  ready();
})();
