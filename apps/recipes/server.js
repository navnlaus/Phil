// recipes' server: the recipes (store.js). Runs in the engine's server worker
// (engine/server.js).
//   GET    /api/recipes        {recipes}: every one, its ingredients as read
//   POST   /api/recipes        {name, servings, source, text, steps}: a new one; it, as kept
//   PUT    /api/recipes?id=    the same: changed
//   DELETE /api/recipes?id=
//   GET    /api/view           how the page was left ({metric}); PUT: changed
//   POST   /api/open-url       {url}: a web page (an ingredient's link, where it's from), in the default browser
import { httpError, json } from "../../engine/http.js";
import { Recipes } from "./store.js";

export const UI_DIR = new URL("./ui/", import.meta.url);

export function createServer({ profile = {} }) {
  const store = new Recipes(undefined, { write: !profile.incognito });
  return {
    async handle(req, url) {
      const route = `${req.method} ${url.pathname}`;
      const id = url.searchParams.get("id");
      switch (route) {
        case "GET /api/recipes":
          return json({ recipes: store.list() });
        case "POST /api/recipes":
          return json(store.save({ ...(await req.json()), id: null }));
        case "PUT /api/recipes":
          if (!id) throw httpError(400, "id, please");
          return json(store.save({ ...(await req.json()), id }));
        case "DELETE /api/recipes":
          if (!id) throw httpError(400, "id, please");
          store.remove(id);
          return json({ ok: true });
        case "GET /api/view":
          return json(store.view());
        case "PUT /api/view":
          store.setView(await req.json());
          return json({ ok: true });
        case "POST /api/open-url": {
          const { url: page } = await req.json();
          if (!/^https?:\/\/\S+$/.test(String(page))) throw httpError(400, "A web address (https://…)");
          const child = new Deno.Command("xdg-open", { args: [page], stdin: "null", stdout: "null", stderr: "null" }).spawn();
          child.unref();
          child.status.catch(() => {});
          return json({ ok: true });
        }
      }
      return null;
    },
  };
}
