// The playlist on YouTube: a playlist of yours there, "Watch" (private), kept as phil's playlist is
// (store.js: each video once, the first added first: YouTube lists them as they're added). Done
// in a youtube.com page of a window's (its DevTools' Runtime.evaluate, salir's cdp), as YouTube's
// own page does it: its InnerTube API, signed in as you are there (SAPISIDHASH: its cookie's
// hash, the page's origin; the page's context and session).

/** The expression that, evaluated in a youtube.com page, finds or makes the list (`list`: its id,
 *  if known), adds `add` to it, takes `remove` off it: {list, added, removed, missing?, error?}. */
export function youtubeSyncExpression({ list = null, add = [], remove = [], title = "Watch" }) {
  return `(${sync.toString()})(${JSON.stringify(list)}, ${JSON.stringify(add)}, ${JSON.stringify(remove)}, ${JSON.stringify(title)})`;
}

// (Run in the page: nothing of phil's there.)
async function sync(list, add, remove, title) {
  const cfg = globalThis.ytcfg?.data_ ?? {};
  const context = cfg.INNERTUBE_CONTEXT;
  if (!context) return { error: "the YouTube page isn't ready yet" };
  const cookie = (name) => document.cookie.split(/;\s*/).find((c) => c.startsWith(`${name}=`))?.slice(name.length + 1);
  const sid = cookie("SAPISID") ?? cookie("__Secure-3PAPISID");
  if (!sid || cfg.LOGGED_IN === false) return { error: "not signed in to YouTube" };
  const origin = "https://www.youtube.com", ts = Math.floor(Date.now() / 1000);
  const digest = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(`${ts} ${sid} ${origin}`));
  const auth = `SAPISIDHASH ${ts}_${[...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
  const call = async (path, body) => {
    const r = await fetch(`/youtubei/v1/${path}?prettyPrint=false`, {
      method: "POST",
      credentials: "include",
      headers: {
        "content-type": "application/json",
        authorization: auth,
        "x-origin": origin,
        "x-goog-authuser": String(cfg.SESSION_INDEX ?? 0),
        ...(cfg.DELEGATED_SESSION_ID ? { "x-goog-pageid": String(cfg.DELEGATED_SESSION_ID) } : {}),
        "x-youtube-client-name": String(cfg.INNERTUBE_CONTEXT_CLIENT_NAME ?? 1),
        "x-youtube-client-version": String(cfg.INNERTUBE_CLIENT_VERSION ?? context.client?.clientVersion ?? ""),
      },
      body: JSON.stringify({ context, ...body }),
    });
    return { ok: r.ok, status: r.status, json: await r.json().catch(() => ({})) };
  };
  const text = (t) => t?.simpleText ?? t?.content ?? t?.runs?.map((r) => r.text).join("") ?? (typeof t === "string" ? t : "");
  const out = { list, added: [], removed: [] };

  // Its id: known, or one of yours titled so (the "Save to playlist" dialog's list of them), or a
  // new one, private, made with the first of them in it.
  if (!out.list) {
    const probe = add[0] ?? remove[0] ?? "jNQXAC9IVRw";
    const r = await call("playlist/get_add_to_playlist", { videoIds: [probe], excludeWatchLater: true });
    if (!r.ok) return { ...out, error: `YouTube said ${r.status} (its playlists)` };
    const found = [];
    const walk = (o) => {
      if (!o || typeof o !== "object") return;
      if (typeof o.playlistId === "string" && o.title) found.push({ id: o.playlistId, title: text(o.title) });
      for (const v of Object.values(o)) walk(v);
    };
    walk(r.json);
    out.list = found.find((p) => p.title === title)?.id ?? null;
    if (!out.list) {
      const first = add.slice(0, 50);
      const made = await call("playlist/create", { title, privacyStatus: "PRIVATE", ...(first.length ? { videoIds: first } : {}) });
      if (!made.ok || !made.json.playlistId) return { ...out, error: `YouTube couldn't make the playlist (${made.status})` };
      out.list = made.json.playlistId;
      out.added.push(...first);
    }
  }

  // The rest added, 50 at a time; those taken away.
  const edit = async (actions) => {
    const r = await call("browse/edit_playlist", { playlistId: out.list, actions });
    if (r.status === 404 || /not.?found|doesn't exist/i.test(JSON.stringify(r.json.error ?? ""))) return "missing";
    return r.ok && r.json.status === "STATUS_SUCCEEDED" ? "ok" : `YouTube said ${r.status}`;
  };
  const rest = add.filter((v) => !out.added.includes(v));
  for (let i = 0; i < rest.length; i += 50) {
    const batch = rest.slice(i, i + 50);
    const how = await edit(batch.map((v) => ({ action: "ACTION_ADD_VIDEO", addedVideoId: v })));
    if (how === "missing") return { ...out, missing: true };
    if (how !== "ok") return { ...out, error: `${how} (adding)` };
    out.added.push(...batch);
  }
  for (const v of remove) {
    const how = await edit([{ action: "ACTION_REMOVE_VIDEO_BY_VIDEO_ID", removedVideoId: v }]);
    if (how === "missing") return { ...out, missing: true };
    if (how !== "ok") return { ...out, error: `${how} (taking away)` };
    out.removed.push(v);
  }
  return out;
}
