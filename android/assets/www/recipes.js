// Recipes on the phone: the PC's (recipes', through phil's link; the app keeps
// them, Serve's /recipes/list, for when the PC's away), a list of them, and
// one over it: its ingredients scaled (⅛ to 2×, or any amount typed: 1.5) and in metric or as written
// (ingredients.js, recipes' own), its steps. Added and changed on the PC.
import { celsius, html, plain, show } from "./ingredients.js";
import { render as renderMarkdown } from "./markdown.js";

const $ = (s) => document.querySelector(s);
const put = (el, prop, value) => el[prop] !== value && (el[prop] = value);
const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

const r = { on: false, loaded: false, list: [], away: false, paired: true, pc: "PC", filter: "", shown: null, scale: 1, metric: read("recipeMetric") === "1" };

function read(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

// Keeps `box`'s children in step with `items` by key (reused, moved only when out of place).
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

function showView(on, { push = true } = {}) {
  if (r.on === on) return;
  r.on = on;
  document.body.classList.toggle("recipes-view", on);
  $("#recipes").hidden = !on;
  globalThis.philViews?.update();
  if (on) {
    if (push) history.pushState({ recipes: true }, "");
    renderList();
    load();
  } else {
    closeRecipe({ back: false });
    globalThis.philFiles?.render();
  }
}

async function load() {
  try {
    const res = await fetch("/recipes/list");
    const body = await res.json();
    Object.assign(r, { list: body.recipes ?? [], away: !!body.away, paired: body.paired !== false, pc: body.pc ?? r.pc });
  } catch { /* as it was */ }
  r.loaded = true;
  if (r.on) renderList();
  if (r.shown) renderRecipe();
}

// ---------------------------------------------------------------- the list

function renderList() {
  $("#title").textContent = "Recipes";
  $("#path").textContent = !r.loaded ? "" : !r.paired ? "Not paired with a PC" : r.away ? `${r.pc} away: as last had` : r.pc;
  $("#up").disabled = true;
  const q = r.filter.trim().toLowerCase();
  const list = r.list.filter((x) => !q || x.name.toLowerCase().includes(q) || x.ingredients.some((i) => plain(i.item ?? i.heading).toLowerCase().includes(q)));
  $("#recipes .rc-none").hidden = list.length > 0 || !r.loaded; // (nothing said till the PC's answered, or not)
  $("#recipes .rc-none").textContent = r.list.length ? "None found" : r.paired ? `No recipes yet: they're added on ${r.pc}, in phil's Recipes.` : "Pair with a PC (the gear) to have its recipes here.";
  $("#recipes .rc-find").hidden = r.list.length < 6;
  keyed($("#recipes .rc-items"), list, {
    key: (x) => x.id,
    make: () => {
      const b = document.createElement("button");
      b.append(Object.assign(document.createElement("span"), { className: "rc-n" }), Object.assign(document.createElement("span"), { className: "rc-s" }));
      b.onclick = () => openRecipe(b.recipe.id);
      return b;
    },
    show: (b, x) => {
      b.recipe = x;
      put(b.firstChild, "textContent", x.name);
      put(b.lastChild, "textContent", [x.servings && `Serves ${x.servings}`, `${x.ingredients.filter((i) => i.heading == null).length} ingredients`].filter(Boolean).join(" · "));
    },
  });
}
$("#recipes .rc-find").addEventListener("input", (e) => {
  r.filter = e.target.value;
  renderList();
});

// ---------------------------------------------------------------- one recipe

function openRecipe(id) {
  if (!r.shown) history.pushState({ recipes: true, recipe: id }, "");
  r.shown = id;
  r.scale = 1;
  $("#recipe .rc-scale-input").value = "";
  $("#recipe .rc-scale-input").classList.remove("bad");
  renderRecipe();
  $("#recipe").hidden = false;
  $("#recipe .rc-page").scrollTop = 0;
}

function closeRecipe({ back = true } = {}) {
  if (!r.shown) return;
  r.shown = null;
  $("#recipe").hidden = true;
  if (back) history.back();
}

// "4" → "2" at half; "12 pancakes" → "6 pancakes".
const scaledServings = (s, scale) => (scale === 1 || !s ? s : s.replace(/^(\d+(?:[.,]\d+)?)/, (n) => String(Math.round(Number(n.replace(",", ".")) * scale * 10) / 10)));

function renderRecipe() {
  const x = r.list.find((y) => y.id === r.shown);
  if (!x) return closeRecipe();
  put($("#recipe .rc-title"), "textContent", x.name);
  const host = x.source ? x.source.replace(/^https?:\/\/(www\.)?/, "").replace(/[/?#].*$/, "") : "";
  put($("#recipe .rc-meta"), "innerHTML", [x.servings && esc(`Serves ${scaledServings(x.servings, r.scale)}`), host && `<a href="${esc(x.source)}">${esc(host)}</a>`].filter(Boolean).join(" · "));
  const chip = [...$("#recipe .rc-scale").children].find((b) => Number(b.dataset.scale) === r.scale);
  for (const b of $("#recipe .rc-scale").children) b.classList.toggle("here", b === chip);
  $("#recipe .rc-scale-input").classList.toggle("here", !chip);
  const metric = $("#recipe .rc-metric");
  metric.classList.toggle("on", r.metric);
  metric.setAttribute("aria-checked", String(r.metric));
  keyed($("#recipe .rc-ings"), x.ingredients.map((ing, i) => ({ ing, i })), {
    key: ({ ing, i }) => `${i}:${ing.line}`,
    make: () => document.createElement("li"),
    show: (li, { ing }) => {
      const s = show(ing, { scale: r.scale, toMetric: r.metric });
      li.className = s.heading != null ? "sub" : s.converted ? "converted" : "";
      put(li, "innerHTML", s.heading != null ? esc(s.heading)
        : `<span class="q">${esc(s.amount)}${s.unit ? ` <span class="u">${esc(s.unit)}</span>` : ""}</span><span class="i">${html(s.item)}</span>`);
    },
  });
  const steps = x.steps ? renderMarkdown(r.metric ? celsius(x.steps) : x.steps).html : "";
  put($("#recipe .rc-steps"), "innerHTML", steps);
  $("#recipe .rc-steps-box").hidden = !steps;
}

for (const b of $("#recipe .rc-scale").children) {
  b.onclick = () => {
    r.scale = Number(b.dataset.scale);
    $("#recipe .rc-scale-input").value = "";
    $("#recipe .rc-scale-input").classList.remove("bad");
    renderRecipe();
  };
}
// Any amount: 1.5 (or 1,5) is one and a half; empty: as written.
$("#recipe .rc-scale-input").addEventListener("input", (e) => {
  const text = e.target.value.trim(), n = Number(text.replace(",", "."));
  const ok = !text || (Number.isFinite(n) && n > 0 && n <= 100);
  e.target.classList.toggle("bad", !ok);
  if (!ok) return;
  r.scale = text ? n : 1;
  renderRecipe();
});
$("#recipe .rc-metric").onclick = () => {
  r.metric = !r.metric;
  try {
    localStorage.setItem("recipeMetric", r.metric ? "1" : "0");
  } catch { /* not kept */ }
  renderRecipe();
};
$("#recipe .rc-close").onclick = () => closeRecipe();

addEventListener("popstate", (e) => {
  if (r.shown && !e.state?.recipe) closeRecipe({ back: false });
  if (e.state?.recipes) {
    if (!r.on) showView(true, { push: false });
  } else if (r.on) showView(false, { push: false });
});
// Back in the app: the PC's asked again.
const resumed = globalThis.philResumed;
globalThis.philResumed = () => {
  resumed?.();
  if (r.on) load();
};

globalThis.philRecipes = { on: () => showView(true), off: () => showView(false, { push: false }) };
