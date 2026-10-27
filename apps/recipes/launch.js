// recipes' command line and window URL (engine/apps.js).
export const appId = "recipes";

const HELP = `recipes — your recipes, and how much of what, in metric or halved

Usage: recipes [--incognito]

A recipe: its name, how many it serves, its ingredients pasted in as lines
("2 1/4 cups all purpose flour", bulleted or not, links kept), its steps.
Each ingredient is read as an amount, a unit and what it is, so a recipe can
be shown halved, doubled (or any amount), and in metric: grams for what's
weighed (flour, sugar, butter, by their weight per cup), millilitres for
liquids. On the phone too (phil's app: Recipes). In phil: the sidebar's
Recipes. Runs on phil-engine, like phil; see \`phil-engine --help\` for the
engine options (--browser, --standalone, --quit, --retire).
`;

export function parse(args) {
  if (args.some((a) => a === "-h" || a === "--help")) return { help: HELP };
  const incognito = args.includes("--incognito") || Deno.env.get("PHIL_INCOGNITO") === "1";
  const unknown = args.find((a) => a !== "--incognito");
  if (unknown) throw new Error(unknown.startsWith("-") ? `Unknown option ${unknown}` : "recipes takes no files");
  return { open: {}, profile: incognito ? { incognito: true } : undefined };
}

export function windowUrl(base) {
  return base;
}
