// A recipe's ingredients: pasted lines made into data (parse), and shown again
// (show), scaled (half, double...) and in metric if asked. recipes' server
// parses them when a recipe's saved (its database keeps both, the lines as
// pasted and what they were read as); its page and the phone's (the app's
// copy of this file: android/build.sh) show them.
//
// A line: "* 2 1/4 cups [all purpose flour](https://...)", a bullet ("*", "-",
// "•", "1.") or not; an amount (2, 1.5, 1,5, 1/4, 2 1/4, ½, 1½, a range: 1-2,
// 1 to 2), a unit (cups, tbsp, g, ...), the rest: what it is, its links kept
// (Markdown's). No amount: as it is ("salt to taste"). A line ending in ":"
// ("For the frosting:"): a heading.
//
// Metric: weights in g (kg), volumes in ml (l); a cup (and the like) of
// something whose weight is known (flour, sugar, butter...: DENSITY) in g,
// liquids in ml. Teaspoons and tablespoons stay (5 and 15 ml), unless the
// weight's known. US measures: a cup is 236.6 ml.

/** How lines are read: a recipe read by an older one is read again (store.js). */
export const VERSION = 1;

const UNITS = { // canonical: [ml per one (volume) | g per one (weight) | null, its words]
  tsp: { ml: 4.929, words: ["teaspoons", "teaspoon", "tsps", "tsp", "ts", "t"] },
  tbsp: { ml: 14.787, words: ["tablespoons", "tablespoon", "tbsps", "tbsp", "tbs", "tbl", "ss", "T"] },
  cup: { ml: 236.588, words: ["cups", "cup", "c"] },
  "fl oz": { ml: 29.574, words: ["fluid ounces", "fluid ounce", "fl. oz", "fl oz", "floz"] },
  pint: { ml: 473.176, words: ["pints", "pint", "pts", "pt"] },
  quart: { ml: 946.353, words: ["quarts", "quart", "qts", "qt"] },
  gallon: { ml: 3785.41, words: ["gallons", "gallon", "gal"] },
  ml: { ml: 1, words: ["milliliters", "milliliter", "millilitres", "millilitre", "ml"] },
  cl: { ml: 10, words: ["cl"] },
  dl: { ml: 100, words: ["deciliters", "deciliter", "decilitres", "decilitre", "dl"] },
  l: { ml: 1000, words: ["liters", "liter", "litres", "litre", "l"] },
  oz: { g: 28.3495, words: ["ounces", "ounce", "oz"] },
  lb: { g: 453.592, words: ["pounds", "pound", "lbs", "lb"] },
  g: { g: 1, words: ["grams", "gram", "gr", "g"] },
  kg: { g: 1000, words: ["kilograms", "kilogram", "kilos", "kilo", "kg"] },
  stick: { words: ["sticks", "stick"] }, // (of butter: 113 g)
  pinch: { words: ["pinches", "pinch"] },
  dash: { words: ["dashes", "dash"] },
  clove: { words: ["cloves", "clove"] },
  can: { words: ["cans", "can", "tins", "tin"] },
  package: { words: ["packages", "package", "packets", "packet", "pkg"] },
  slice: { words: ["slices", "slice"] },
  bunch: { words: ["bunches", "bunch"] },
  handful: { words: ["handfuls", "handful"] },
};
// Single letters are case-sensitive (T: tablespoon, t: teaspoon); the rest not.
const UNIT_WORDS = Object.entries(UNITS).flatMap(([unit, u]) => u.words.map((w) => [w, unit])).sort((a, b) => b[0].length - a[0].length);

// Grams in a US cup of each (and whether it's a liquid: shown in ml, not g). The longest name that's in the line wins.
const DENSITY = Object.entries({
  "all purpose flour": 125, "all-purpose flour": 125, "plain flour": 125, "bread flour": 130, "cake flour": 115, "self-raising flour": 125,
  "self rising flour": 125, "whole wheat flour": 120, "wholemeal flour": 120, "rye flour": 100, "almond flour": 96, "ground almonds": 96,
  "coconut flour": 112, flour: 125, cornstarch: 128, "corn starch": 128, cornflour: 128, "potato starch": 150,
  "granulated sugar": 200, "caster sugar": 200, "white sugar": 200, "brown sugar": 213, "light brown sugar": 213, "dark brown sugar": 213,
  "powdered sugar": 120, "icing sugar": 120, "confectioners sugar": 120, "confectioners' sugar": 120, sugar: 200,
  "baking powder": 192, "baking soda": 288, "bicarbonate of soda": 288, "kosher salt": 160, "sea salt": 240, salt: 288,
  "instant yeast": 150, "active dry yeast": 150, "dry yeast": 150, yeast: 150, "cocoa powder": 85, cocoa: 85,
  butter: 227, margarine: 227, shortening: 191, lard: 205, "peanut butter": 258, "rolled oats": 90, oats: 90, rice: 185, "chocolate chips": 170, "shredded coconut": 85,
  "desiccated coconut": 85, raisins: 150, "chopped nuts": 120, walnuts: 120, pecans: 110, almonds: 140, "grated parmesan": 100,
  "shredded cheese": 113, "grated cheese": 113, breadcrumbs: 110, "bread crumbs": 110, "sour cream": 230, "cream cheese": 232,
  yogurt: 245, yoghurt: 245,
}).map(([name, g]) => [name, g, false]).concat(Object.entries({
  milk: 245, buttermilk: 245, water: 237, "heavy cream": 238, "whipping cream": 238, "double cream": 238, cream: 238, "half and half": 242,
  oil: 218, "canola oil": 218, "vegetable oil": 218, "olive oil": 216, "coconut oil": 218, "vanilla extract": 208, vanilla: 208, extract: 208,
  honey: 340, "maple syrup": 315, "golden syrup": 340, molasses: 337, "corn syrup": 328, syrup: 315,
  juice: 240, "lemon juice": 240, "lime juice": 240, "orange juice": 240, vinegar: 240, stock: 240, broth: 240, wine: 240, coffee: 237, beer: 240,
}).map(([name, g]) => [name, g, true])).sort((a, b) => b[0].length - a[0].length);

const FRACTIONS = { "½": 1 / 2, "⅓": 1 / 3, "⅔": 2 / 3, "¼": 1 / 4, "¾": 3 / 4, "⅕": 0.2, "⅖": 0.4, "⅗": 0.6, "⅘": 0.8, "⅙": 1 / 6, "⅚": 5 / 6, "⅛": 1 / 8, "⅜": 3 / 8, "⅝": 5 / 8, "⅞": 7 / 8 };
const FRACTION_CHARS = Object.keys(FRACTIONS).join("");
// One number: "2 1/4", "2¼", "2 ¼", "1/4", "¼", "1.5", "1,5", "2".
const NUMBER = `(?:\\d+\\s+\\d+\\s*\\/\\s*\\d+|\\d+\\s*[${FRACTION_CHARS}]|\\d+\\s*\\/\\s*\\d+|[${FRACTION_CHARS}]|\\d+(?:[.,]\\d+)?)`;
const AMOUNT = new RegExp(`^(${NUMBER})(?:\\s*(?:-|–|—|to|or)\\s*(${NUMBER}))?\\s*`, "i");

function number(s) {
  s = s.trim();
  let m;
  if ((m = /^(\d+)\s+(\d+)\s*\/\s*(\d+)$/.exec(s))) return +m[1] + m[2] / m[3];
  if ((m = new RegExp(`^(\\d+)\\s*([${FRACTION_CHARS}])$`).exec(s))) return +m[1] + FRACTIONS[m[2]];
  if ((m = /^(\d+)\s*\/\s*(\d+)$/.exec(s))) return m[2] > 0 ? m[1] / m[2] : null;
  if (FRACTIONS[s]) return FRACTIONS[s];
  return Number(s.replace(",", "."));
}

/**
 * The lines, read: [{line, amount, amountTo, unit, unitText, item}] (amount
 * null: none; unit null: a count, "2 eggs"; item: the rest, its Markdown
 * links kept), or {line, heading} for a heading. Empty lines left out.
 */
export function parse(text) {
  const out = [];
  for (let raw of String(text ?? "").split(/\r?\n/)) {
    raw = raw.trim();
    const line = raw.replace(/^(?:[-*•·+▪◦]|\d+[.)](?=\s))\s*/, "").replace(/^\[[ xX]\]\s*/, "").trim();
    if (!line) continue;
    if (/:$/.test(line) && !/^\d/.test(line) && line.length < 80) {
      out.push({ line, heading: line.replace(/:$/, "").replace(/^#+\s*/, "").replace(/\*\*/g, "") });
      continue;
    }
    if (/^#{1,6}\s/.test(line)) {
      out.push({ line, heading: line.replace(/^#+\s*/, "") });
      continue;
    }
    const m = AMOUNT.exec(line);
    if (!m) {
      out.push({ line, amount: null, amountTo: null, unit: null, unitText: null, item: line });
      continue;
    }
    let rest = line.slice(m[0].length);
    let unit = null, unitText = null;
    for (const [word, u] of UNIT_WORDS) {
      const exact = word.length === 1 || word === "ss" || word === "ts"; // (case matters: T, t)
      const head = exact ? rest.slice(0, word.length) : rest.slice(0, word.length).toLowerCase();
      if (head !== word || /[\p{L}\d]/u.test(rest[word.length] ?? "")) continue;
      unit = u;
      unitText = rest.slice(0, word.length);
      rest = rest.slice(word.length).replace(/^\.(?=\s|$)/, "");
      break;
    }
    rest = rest.replace(/^\s*of\s+/i, "").trim();
    out.push({ line, amount: number(m[1]), amountTo: m[2] ? number(m[2]) : null, unit, unitText, item: rest });
  }
  return out;
}

// ---------------------------------------------------------------- shown

/** An item as HTML: its text, its Markdown links as links (web ones only). */
export function html(item) {
  const esc = (t) => t.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  return String(item ?? "").split(/(\[[^\]]*\]\([^)\s]*\))/).map((part) => {
    const m = /^\[([^\]]*)\]\((https?:\/\/[^)\s]*)\)$/.exec(part);
    return m ? `<a href="${esc(m[2])}" target="_blank" rel="noopener noreferrer">${esc(m[1])}</a>` : esc(part.replace(/[*_`]/g, ""));
  }).join("");
}

/** An item's text, its Markdown links' text only (for finding it in DENSITY, and for search). */
export const plain = (item) => String(item ?? "").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[*_`]/g, "");

function densityOf(item) {
  const name = plain(item).toLowerCase();
  for (const [key, g, liquid] of DENSITY) if (new RegExp(`(^|[^\\p{L}])${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^\\p{L}])`, "u").test(name)) return { g, liquid };
  return null;
}

/** "2¼", "⅓", "1.5" (decimals where no fraction comes close; `loose`: the closest fraction, a spoon's). */
export function fraction(n, { loose = false } = {}) {
  if (n == null || !Number.isFinite(n)) return "";
  const whole = Math.floor(n + 1e-9), part = n - whole;
  if (part < 0.03) return String(whole);
  if (part > 0.97) return String(whole + 1);
  const glyphs = [...(whole ? [] : [[1 / 16, "1/16"]]), [1 / 8, "⅛"], [1 / 4, "¼"], [1 / 3, "⅓"], [3 / 8, "⅜"], [1 / 2, "½"], [5 / 8, "⅝"], [2 / 3, "⅔"], [3 / 4, "¾"], [7 / 8, "⅞"]];
  const [v, g] = glyphs.reduce((best, x) => (Math.abs(x[0] - part) < Math.abs(best[0] - part) ? x : best));
  if (Math.abs(v - part) > 0.04 && !loose) return String(Math.round(n * 100) / 100);
  return (whole ? String(whole) : "") + g;
}

// A metric amount, rounded as a kitchen scale or jug would.
function metric(n, unit) {
  const round = (x) => (x < 5 ? Math.round(x * 2) / 2 : x < 100 ? Math.round(x) : x < 1000 ? Math.round(x / 5) * 5 : x);
  if (unit === "g" && n >= 1000) return { amount: Math.round(n / 10) / 100, unit: "kg" };
  if (unit === "ml" && n >= 1000) return { amount: Math.round(n / 10) / 100, unit: "l" };
  return { amount: round(n), unit };
}
const decimal = (n) => String(n);

const SPOONS = new Set(["tsp", "tbsp"]);
const ABBREVIATIONS = new Set(["t", "ts", "tsp", "tsps", "tbs", "tbl", "tbsp", "tbsps", "ss", "c", "fl oz", "fl. oz", "floz", "pt", "pts", "qt", "qts", "gal", "ml", "cl", "dl", "l", "oz", "lb", "lbs", "g", "gr", "kg", "pkg"]);

/**
 * One ingredient as shown, `scale` times as much, in metric if `toMetric`:
 * {amount: "2¼" | "1–2" | "250" | "", unit: "cups" | "g" | "", item, converted: whether metric changed it}.
 */
export function show(ing, { scale = 1, toMetric = false } = {}) {
  if (ing.heading != null) return { heading: ing.heading };
  if (ing.amount == null) return { amount: "", unit: "", item: ing.item, converted: false };
  const a = ing.amount * scale, b = ing.amountTo != null ? ing.amountTo * scale : null;
  const u = ing.unit ? UNITS[ing.unit] : null;
  const range = (f) => (b != null ? `${f(a)}–${f(b)}` : f(a));
  // Metric already (g, ml, dl...): decimals, in the unit it's in.
  if (u && (u.g || u.ml) && (["g", "kg", "ml", "cl", "dl", "l"].includes(ing.unit))) {
    const round = (n) => String(n >= 100 ? Math.round(n) : n >= 10 ? Math.round(n * 10) / 10 : Math.round(n * 100) / 100);
    return { amount: range(round), unit: ing.unitText, item: ing.item, converted: false };
  }
  if (toMetric && u) {
    let to = null; // [g or ml in one, "g" | "ml"]
    const density = u.ml || ing.unit === "stick" ? densityOf(ing.item) : null;
    if (ing.unit === "stick" && /butter|margarine/i.test(plain(ing.item))) to = [113.4, "g"];
    else if (u.g) to = [u.g, "g"];
    else if (u.ml && density && !density.liquid) to = [u.ml * density.g / UNITS.cup.ml, "g"];
    else if (u.ml && !SPOONS.has(ing.unit)) to = [u.ml, "ml"]; // (a teaspoon of a liquid, or of what's not known: a teaspoon)
    if (to) {
      const x = metric(a * to[0], to[1]), y = b != null ? metric(b * to[0], to[1]) : null;
      return { amount: y && y.unit === x.unit ? `${decimal(x.amount)}–${decimal(y.amount)}` : decimal(x.amount), unit: x.unit, item: ing.item, converted: true };
    }
  }
  // Scaled down: a smaller measure for a little (under ¼ cup: tablespoons; under one: teaspoons).
  let unit = ing.unit, typed = ing.unitText, x = a, y = b;
  const long = typed && !ABBREVIATIONS.has(typed.toLowerCase());
  if (scale < 1 && unit === "cup" && (y ?? x) < 0.25 - 1e-9) [unit, typed, x, y] = ["tbsp", long ? "tablespoons" : "tbsp", x * 16, y != null ? y * 16 : null];
  if (scale < 1 && unit === "tbsp" && (y ?? x) < 1 - 1e-9) [unit, typed, x, y] = ["tsp", long ? "teaspoons" : "tsp", x * 3, y != null ? y * 3 : null];
  const spoon = SPOONS.has(unit);
  // Cups that no fraction measures (9/16): the quarter cups, and tablespoons for the rest ("½ cup + 1 tbsp").
  if (unit === "cup" && y == null && !/^\d*[¼½¾⅓⅔⅛⅜⅝⅞]?$/.test(fraction(x))) {
    const cups = Math.floor(x * 4 + 1e-9) / 4, tbsp = (x - cups) * 16;
    return { amount: fraction(cups) || "0", unit: `${unitWord(unit, typed, cups || 1)} + ${fraction(tbsp, { loose: true })} tbsp`, item: ing.item, converted: false };
  }
  const amount = y != null ? `${fraction(x, { loose: spoon })}–${fraction(y, { loose: spoon })}` : fraction(x, { loose: spoon });
  return { amount, unit: unitWord(unit, typed, y ?? x), item: ing.unit ? ing.item : counted(ing.item, ing.amountTo ?? ing.amount, y ?? x), converted: false };
}

// What's counted ("2 eggs"), one or more of it now: "1 egg", "2 eggs"; only when it crosses one. The
// word that's counted: the last before a comma or bracket ("large egg", "asparagus spears"), or
// before "of" ("cloves of garlic"); not the first ("2 larges egg").
function counted(item, was, now) {
  if ((was > 1) === (now > 1)) return item;
  const phrase = /^[^,(]*/.exec(item)[0], of = phrase.search(/\s+of\s/);
  const m = /([a-z]+)$/.exec((of > 0 ? phrase.slice(0, of) : phrase).trimEnd());
  if (!m) return item;
  const w = m[1], at = m.index;
  const to = now > 1 ? (/(s|x|ch|sh|o)$/.test(w) ? `${w}es` : w.endsWith("y") && !/[aeiou]y$/.test(w) ? `${w.slice(0, -1)}ies` : `${w}s`)
    : /ies$/.test(w) ? `${w.slice(0, -3)}y` : /(ses|xes|ches|shes|oes)$/.test(w) ? w.slice(0, -2) : /[^s]s$/.test(w) ? w.slice(0, -1) : w;
  return item.slice(0, at) + to + item.slice(at + w.length);
}

// The unit as it was written, singular or plural for the amount now ("1½ teaspoons", "¾ teaspoon").
function unitWord(unit, typed, n) {
  if (!typed) return "";
  if (ABBREVIATIONS.has(typed.toLowerCase()) || typed === typed.toUpperCase()) return typed; // (an abbreviation: as it is)
  const w = typed.toLowerCase(), words = UNITS[unit]?.words ?? [];
  const one = w.endsWith("s") && words.includes(w.slice(0, -1)) ? w.slice(0, -1) : w.endsWith("es") && words.includes(w.slice(0, -2)) ? w.slice(0, -2) : w;
  const many = words.find((x) => x === `${one}s` || x === `${one}es`) ?? one;
  return n > 1 ? many : one;
}

/** °F in a recipe's steps, with °C after it, for metric ("350°F (175°C)"). */
export const celsius = (text) => String(text ?? "").replace(/(\d{2,3})\s*°?\s*(?:F\b|degrees F(?:ahrenheit)?\b)/g, (m, f) => `${m} (${Math.round((f - 32) * 5 / 9 / 5) * 5}°C)`);
