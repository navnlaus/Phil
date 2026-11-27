// What each process is, for the System load page (load.js): a note, {title, text, source, pages?},
// from (the first that has one):
//
//   - the process itself: $XDG_RUNTIME_DIR/process-notes/<pid>.json (engine/notes.js; salir's
//     src/notes.rs: its renderers say which pages they run), taken only if the process at that pid
//     started when the note says (/proc's start time), so one left by a process gone describes
//     no other given its pid (and is taken away);
//   - yours: $XDG_CONFIG_HOME/phil/process-notes.json, [{match: {exe, name, args}, title, text}]
//     (the page's "Note it" writes them): a process matches by its program (exe: its path),
//     its name, and its arguments containing `args`, whichever are given; never by a pid;
//   - the `described` command's (scripts/described: a command run noted, or one running): its own
//     note, as the first; what it starts, and theirs, listed as its ("within");
//   - phil's own, below: by name, by Chromium's --type=, by a forked process's threads (a
//     zygote's children keep its command line: their threads say what they are).
//
// Each process's program and threads, read once (by pid and start: the same process).

import { join } from "@std/path";

const run = async (script) => {
  const out = await new Deno.Command("sh", { args: ["-c", script], stdin: "null", stdout: "piped", stderr: "null" }).output();
  return new TextDecoder().decode(out.stdout);
};

const notesDir = () => join(Deno.env.get("XDG_RUNTIME_DIR") || "/tmp", "process-notes");
export const yourNotesFile = () => join(Deno.env.get("XDG_CONFIG_HOME") || join(Deno.env.get("HOME") ?? "/", ".config"), "phil", "process-notes.json");

/** Your notes, as written (an empty list: none). */
export async function yourNotes() {
  try {
    const v = JSON.parse(await Deno.readTextFile(yourNotesFile()));
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

export async function saveYourNotes(list) {
  const file = yourNotesFile();
  await Deno.mkdir(join(file, ".."), { recursive: true });
  await Deno.writeTextFile(file, JSON.stringify(list, null, 2) + "\n");
}

// ---------------------------------------------------------------- phil's own

const UTILITIES = {
  "network.mojom.NetworkService": ["Network service", "Makes every web request of this browser's (its cookies and cache with them)."],
  "audio.mojom.AudioService": ["Audio service", "Plays and records the pages' sound."],
  "storage.mojom.StorageService": ["Storage service", "Keeps the sites' storage: their local storage, databases, caches."],
  "data_decoder.mojom.DataDecoderService": ["Data decoder", "Decodes images and data from the web (JSON, XML...), apart from the rest, for safety."],
  "video_capture.mojom.VideoCaptureService": ["Video capture", "The camera's pictures, for pages that use it."],
  "proxy_resolver.mojom.ProxyResolverFactory": ["Proxy resolver", "Works out which proxy a request goes through (a PAC script)."],
};

const NAMES = {
  Hyprland: ["Window manager", "Hyprland, the Wayland compositor: draws every window and the desktop, gets the keyboard and mouse."],
  Xwayland: ["X11 for older programs", "Runs programs made for X11 (the older display system) in Wayland."],
  quickshell: ["Omarchy's shell", "The bar, its widgets, notifications, menus and on-screen displays."],
  "start-hyprland": ["Session", "Started Hyprland and keeps the session (its programs are under it)."],
  uwsm: ["Session", "Universal Wayland Session Manager: starts Hyprland's session and its programs."],
  pipewire: ["Sound and video server", "PipeWire: every program's sound (and screen sharing) goes through it."],
  "pipewire-pulse": ["Sound for PulseAudio programs", "PipeWire's stand-in for PulseAudio, for programs made for it."],
  wireplumber: ["Sound routing", "WirePlumber: decides where sound goes (which speakers, headphones) and remembers volumes."],
  "dbus-broker": ["Message bus", "D-Bus: programs talking to each other (notifications, media keys, portals...)."],
  "dbus-broker-lau": ["Message bus", "Starts D-Bus, the bus programs talk to each other on."],
  "dbus-daemon": ["Message bus", "D-Bus: programs talking to each other."],
  "xdg-desktop-portal": ["Desktop portals", "File choosers, screen sharing, opening links: for apps that ask the desktop."],
  "xdg-desktop-por": ["Desktop portals", "File choosers, screen sharing, opening links: for apps that ask the desktop."],
  "systemd-logind": ["Logins", "Users' sessions, the power key, suspend and lid switch."],
  "systemd-journal": ["System log", "Keeps the system's and programs' logs (journalctl)."],
  "systemd-udevd": ["Devices", "Sets up devices as they come and go (USB, disks...)."],
  "systemd-resolve": ["Name lookups", "Turns names into addresses (DNS)."],
  "systemd-timesyn": ["Clock", "Keeps the clock right from the network."],
  "systemd-oomd": ["Out-of-memory guard", "Stops programs before memory runs out."],
  NetworkManager: ["Network", "Keeps the network connected (wired, Wi-Fi, VPNs)."],
  wpa_supplicant: ["Wi-Fi", "Joins Wi-Fi networks."],
  bluetoothd: ["Bluetooth", "Bluetooth devices."],
  "avahi-daemon": ["Local network names", "Finds devices on the local network, and its .local names."],
  tailscaled: ["Tailscale", "The Tailscale VPN."],
  keyd: ["Key remapping", "keyd: remaps keys for every keyboard."],
  "polkit-agent-he": ["Admin password", "Asks for a password when a program wants to do an admin's thing."],
  polkitd: ["Admin permissions", "Decides whether a program may do an admin's thing."],
  "gnome-keyring-d": ["Passwords", "Keeps passwords and keys for programs."],
  hypridle: ["Idle", "Locks the screen and sleeps after a while idle."],
  hyprsunset: ["Night light", "Warms the screen's colours in the evening."],
  fcitx5: ["Input method", "Typing other scripts and accents."],
  voxtype: ["Voice typing", "voxtype: speech to text, typed where you are."],
  "voxtype-osd-gtk": ["Voice typing's display", "voxtype's on-screen display while it listens."],
  brave: ["Brave", "The Brave browser (its own processes under it: renderers, GPU, network...)."],
  salir: ["salir", "phil's window engine (Chromium's): its processes under it."],
  claude: ["Claude Code", "Claude Code, in a terminal."],
  bash: ["Shell", "A bash shell."],
  zsh: ["Shell", "A zsh shell."],
  mpv: ["mpv", "The mpv video player."],
  "panda-dl": ["Downloads", "phil's download manager (downloads and torrents)."],
};

// phil's note for `p`, from its name, its arguments, its parent, its threads (`threads(p)`).
function builtin(p, byPid, threads) {
  const type = /(?:^|\s)--type=([\w-]+)/.exec(p.args)?.[1];
  const parent = byPid.get(p.ppid);
  if (type === "zygote" && /--type=zygote/.test(parent?.args ?? "")) {
    // (A zygote's child: forked, its command line the zygote's; its threads say what it is.)
    const t = threads(p);
    if (!t) return null;
    if (t.has("VizCompositorTh") || t.has("CrGpuMain")) return ["GPU process", "Draws every page of this browser's on the GPU: puts their layers together, runs WebGL, decodes video."];
    if (t.has("Compositor")) return ["Renderer", "A page's process: runs a site's pages (their HTML, CSS and JavaScript). Each site has its own: a tab, a frame of another site, the browser's own window; one kept ready for the next."];
    return ["Utility process", "One of Chromium's helpers (storage, data decoding...), started from the zygote."];
  }
  if (type === "zygote") {
    return /--no-zygote-sandbox/.test(p.args)
      ? ["Zygote (unsandboxed)", "A ready copy of the program, from which Chromium starts its GPU process: forked, quicker than starting a program."]
      : ["Zygote", "A ready copy of the program, from which Chromium starts pages' processes (renderers) and some helpers: forked, quicker than starting a program."];
  }
  if (type === "renderer") return ["Renderer", "A page's process: runs a site's pages (their HTML, CSS and JavaScript)."];
  if (type === "gpu-process") return ["GPU process", "Draws every page of this browser's on the GPU: puts their layers together, runs WebGL, decodes video."];
  if (type === "utility") {
    const sub = /--utility-sub-type=([\w.]+)/.exec(p.args)?.[1] ?? "";
    return UTILITIES[sub] ?? ["Utility process", `One of Chromium's helpers${sub ? ` (${sub})` : ""}.`];
  }
  if (type === "crashpad-handler" || p.name === "chrome_crashpad" || p.name === "crashpad_handle") return ["Crash reporter", "Writes a report if the browser crashes."];
  if (type) return [`Chromium: ${type}`, `One of Chromium's processes (--type=${type}).`];
  if (p.name === "phil-engine" && /--term-host/.test(p.args)) return ["A terminal's host", "Keeps one of phil's terminals going (its shell, and what's running in it) apart from the engine."];
  if (p.name === "phil-engine" && /--serve/.test(p.args)) return ["phil's engine", "Runs phil's apps (each one's server) and their windows (salir)."];
  return NAMES[p.name] ?? null;
}

// ---------------------------------------------------------------- notes, each sample

export function createDescriber() {
  const exes = new Map(), threadNames = new Map(); // "pid:start" -> program path, thread names (Set)

  // What isn't known yet of the processes listed: their programs, the forked ones' threads.
  async function learn(list, byPid) {
    const key = (p) => `${p.pid}:${p.start}`;
    const live = new Set(list.map(key));
    for (const m of [exes, threadNames]) for (const k of m.keys()) if (!live.has(k)) m.delete(k);
    const newExes = list.filter((p) => !exes.has(key(p)));
    if (newExes.length) {
      const out = await run(`find ${newExes.map((p) => `/proc/${p.pid}/exe`).join(" ")} -maxdepth 0 -printf '%p\\t%l\\n' 2>/dev/null`);
      const got = new Map();
      for (const line of out.split("\n")) {
        const m = /^\/proc\/(\d+)\/exe\t(.*)$/.exec(line);
        if (m) got.set(Number(m[1]), m[2].replace(/ \(deleted\)$/, ""));
      }
      for (const p of newExes) exes.set(key(p), got.get(p.pid) ?? "");
    }
    const forked = list.filter((p) => /--type=zygote/.test(p.args) && /--type=zygote/.test(byPid.get(p.ppid)?.args ?? "") && !threadNames.has(key(p)));
    if (forked.length) {
      const out = await run(forked.map((p) => `echo @${p.pid}; cat /proc/${p.pid}/task/*/comm 2>/dev/null`).join("; "));
      let at = null;
      const got = new Map();
      for (const line of out.split("\n")) {
        if (line.startsWith("@")) got.set((at = Number(line.slice(1))), new Set());
        else if (at && line) got.get(at).add(line);
      }
      for (const p of forked) threadNames.set(key(p), got.get(p.pid) ?? new Set());
    }
  }

  // The processes' own notes: those whose process is the one that wrote it (the others: taken away).
  async function ownNotes(byPid) {
    const notes = new Map();
    let entries = [];
    try {
      entries = [...Deno.readDirSync(notesDir())];
    } catch {
      return notes;
    }
    await Promise.all(entries.map(async (e) => {
      const m = /^(\d+)\.json$/.exec(e.name);
      if (!m) return;
      const pid = Number(m[1]), file = join(notesDir(), e.name);
      const p = byPid.get(pid);
      try {
        const n = JSON.parse(await Deno.readTextFile(file));
        if (p && n.start === p.start) return void notes.set(pid, n);
      } catch { /* half written: next time */ }
      // (Its process gone, or another at its pid now: taken away. Not one just written, by a process
      // started since the list was taken.)
      const age = Date.now() - ((await Deno.stat(file).catch(() => null))?.mtime?.getTime() ?? Date.now());
      if (age > 30_000) await Deno.remove(file).catch(() => {});
    }));
    return notes;
  }

  return {
    /** Each process in `list` given its note ({title, text, source, pages?}) and program (exe). */
    async describe(list) {
      const byPid = new Map(list.map((p) => [p.pid, p]));
      await learn(list, byPid).catch(() => {});
      const [own, yours] = await Promise.all([ownNotes(byPid), yourNotes()]);
      for (const p of list) {
        p.exe = exes.get(`${p.pid}:${p.start}`) ?? "";
        const o = own.get(p.pid);
        if (o) {
          p.note = { title: o.title, text: o.text, source: o.by === "described" ? "described" : "self", ...(o.pages ? { pages: o.pages } : {}) };
          continue;
        }
        const i = yours.findIndex((n) => n?.match && (!n.match.exe || n.match.exe === p.exe) && (!n.match.name || n.match.name === p.name) && (!n.match.args || p.args.includes(n.match.args)) && (n.match.exe || n.match.name || n.match.args));
        if (i >= 0) {
          p.note = { title: yours[i].title ?? "", text: yours[i].text ?? "", source: "yours", index: i };
          continue;
        }
        const b = builtin(p, byPid, (q) => threadNames.get(`${q.pid}:${q.start}`) ?? null);
        if (b) p.note = { title: b[0], text: b[1], source: "phil" };
      }
      // (What a described process started, and theirs: its, unless noted themselves.)
      for (const p of list) {
        if (p.note && p.note.source !== "phil") continue;
        for (let q = byPid.get(p.ppid), hops = 0; q && hops < 64; q = byPid.get(q.ppid), hops++) {
          if (q.note?.source !== "described") continue;
          p.note = { title: q.note.title, text: `Started by “${q.note.title}” (pid ${q.pid}, described: ${q.note.text || "no more said"}).`, source: "within" };
          break;
        }
      }
      named(list, byPid, own);
    },
  };
}

// Each process's name as listed (`display`), where its program's says little: a renderer of
// salir's, its pages' apps ("browser": a web page, or the browser's own window; "phil": phil's
// window...: the engines' notes say which address is which app's); salir itself, the apps under
// it; a helper with its parent's name (salir's, Brave's: zygote, GPU process...), what it is.
function named(list, byPid, own) {
  const appOf = new Map(); // origin -> app
  for (const n of own.values()) for (const [origin, app] of Object.entries(n.apps ?? {})) appOf.set(origin, app);
  const appsOf = (p) => {
    const apps = new Set();
    for (const pg of p.note?.pages ?? []) {
      if (pg.web) apps.add("browser");
      else {
        try {
          apps.add(appOf.get(new URL(pg.url).origin) ?? "app page");
        } catch { /* not an address */ }
      }
    }
    return apps;
  };
  const kids = new Map();
  for (const p of list) (kids.get(p.ppid) ?? kids.set(p.ppid, []).get(p.ppid)).push(p);
  for (const p of list) {
    const apps = appsOf(p);
    if (apps.size) p.display = [...apps].join(" · ");
    else if (p.note && byPid.get(p.ppid)?.name === p.name && p.note.title !== p.name) p.display = p.note.title;
  }
  // (salir's own: the apps its renderers run pages of.)
  for (const p of list) {
    if (p.note?.title !== "salir") continue;
    const apps = new Set(), walk = (q) => (kids.get(q.pid) ?? []).forEach((c) => (appsOf(c).forEach((a) => apps.add(a)), walk(c)));
    walk(p);
    apps.delete("app page");
    if (apps.size) p.display = [...apps].join(" · ");
  }
}

/** One process in full (the page's details): its arguments as given, its program, its folder... */
export async function processDetails(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const out = await run(`cd /proc/${pid} 2>/dev/null || exit; cat stat; echo; echo @@@; tr '\\0' '\\001' < cmdline; echo; echo @@@; readlink exe; readlink cwd; echo @@@; grep -E '^(Uid|State|VmHWM|VmSwap|Threads):' status; echo @@@; ls fd 2>/dev/null | wc -l; echo @@@; grep '^btime' /proc/stat`);
  const [stat, cmd, links, status, fds, btime] = out.split("@@@\n");
  if (!stat?.trim()) return null;
  const f = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const [exe, cwd] = (links ?? "").split("\n");
  const st = Object.fromEntries((status ?? "").split("\n").map((l) => l.split(":\t")).filter((x) => x.length === 2).map(([k, v]) => [k, v.trim()]));
  const uid = Number((st.Uid ?? "").split(/\s+/)[0]);
  const user = Number.isFinite(uid) ? (await run(`getent passwd ${uid} | cut -d: -f1`)).trim() || String(uid) : "";
  const boot = Number((btime ?? "").split(" ")[1]);
  const start = Number(f[19]);
  const kb = (s) => (s ? Number(s.split(" ")[0]) * 1024 : null);
  return {
    pid, start, ppid: Number(f[1]),
    args: (cmd ?? "").replace(/\n$/, "").split("\u0001").filter((a, i, all) => i < all.length - 1 || a !== ""),
    exe: (exe ?? "").replace(/ \(deleted\)$/, ""), cwd: cwd ?? "", user, state: st.State ?? "", threads: Number(st.Threads) || null,
    peak: kb(st.VmHWM), swap: kb(st.VmSwap), files: Number(fds) || null,
    started: Number.isFinite(boot) && Number.isFinite(start) ? (boot + start / 100) * 1000 : null,
  };
}
