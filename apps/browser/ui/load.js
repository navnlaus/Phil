// The load page (browser:load): the system's load, the GPU's first: its load and memory over the
// last two minutes, how hot, how hungry, how fast; the CPU's (each core's) and memory's; then the
// processes, a tree: each that's started on its own (a child of the system's or the session's
// systemd), its children's shares in its own till it's opened. From /api/load (load.js), every
// second while it's shown. Its elements made once, then changed in place as the numbers change.

const HISTORY = 120; // samples (seconds) in the charts
const history = { gpu: [], vram: [], cpu: [], mem: [] }; // (kept while the browser's open: the page shown again, its charts as they were)
const opened = new Set(); // the processes opened ("pid:start")
// Each process's last minute ("pid:start" -> {gpu, gpuMem, cpu}: a sample a second): sorted by
// those averages, the list doesn't jump about with every second's.
const recent = new Map();
const SORT_WINDOW = 60;
let sortBy = "gpu", filter = "";

const GB = 1024 ** 3, MB = 1024 ** 2;
const bytes = (n) => (n == null ? "—" : n >= GB ? `${(n / GB).toFixed(1)} GB` : n >= MB ? `${Math.round(n / MB)} MB` : `${Math.round(n / 1024)} kB`);
const pct = (n) => (n == null ? "—" : `${Math.round(n)}%`);

/** The page in `page`; what it does stopped by the function it returns (another page shown). */
export function loadPage(page, { api, askPassword }) {
  page.innerHTML = `<div class="load">
    <h1>System load <span class="sub"></span></h1>
    <section class="card gpu">
      <div class="hero">
        ${ring("gpu", "GPU")}
        <div class="chart-box"><div class="plot"><canvas class="chart" data-series="gpu vram"></canvas></div>
          <div class="legend"><span class="k gpu">GPU load</span><span class="k vram">GPU memory</span><span class="ago">2 min</span></div></div>
      </div>
      <div class="gtiles">
        ${tile("vram", "GPU memory")}${tile("temp", "Temperature")}${tile("power", "Power")}${tile("clock", "Core clock")}
        ${tile("memclock", "Memory clock")}${tile("fan", "Fan")}${tile("codec", "Video encode · decode")}${tile("pcie", "PCIe")}
      </div>
      <div class="no-gpu" hidden>No NVIDIA GPU here (NVML, its driver's library, isn't).</div>
    </section>
    <div class="pair">
      <section class="card cpu">
        <div class="hero">${ring("cpu", "CPU")}<div class="chart-box"><div class="plot"><canvas class="chart" data-series="cpu"></canvas></div><div class="legend"><span class="k cpu">CPU</span><span class="loadavg"></span></div></div></div>
        <div class="cores"></div>
      </section>
      <section class="card mem">
        <div class="hero">${ring("mem", "Memory")}<div class="chart-box"><div class="plot"><canvas class="chart" data-series="mem"></canvas></div><div class="legend"><span class="k mem">Memory used</span></div></div></div>
        <div class="memline"></div>
      </section>
    </div>
    <section class="card procs">
      <div class="ptools"><h2>Processes</h2><span class="grow"></span><input type="search" placeholder="Find a process" spellcheck="false"></div>
      <div class="phead"><span class="name">Process</span><button data-sort="gpu" title="Sorted by the last minute's average">GPU</button><button data-sort="gpuMem" title="Sorted by the last minute's average">GPU memory</button><button data-sort="cpu" title="Sorted by the last minute's average">CPU</button><button data-sort="rss">Memory</button></div>
      <div class="prows"></div>
    </section>
  </div>`;
  const $ = (s) => page.querySelector(s);
  const search = $(".ptools input");
  search.value = filter;
  search.addEventListener("input", () => ((filter = search.value.trim().toLowerCase()), last && procs(last)));
  search.placeholder = "Find a process ( / )";
  // (/: to the search, as on many sites' pages; Esc there: out of it, the search cleared.)
  const slash = (e) => {
    if (e.key !== "/" || e.ctrlKey || e.altKey || e.metaKey || e.target.closest?.("input, textarea, select")) return;
    e.preventDefault();
    search.focus();
    search.select();
    swallow = true; // (the "/" typed after it: salir's text comes apart from its key)
    setTimeout(() => (swallow = false), 300);
  };
  let swallow = false;
  search.addEventListener("beforeinput", (e) => {
    if (swallow && e.data === "/") e.preventDefault();
    swallow = false;
  });
  addEventListener("keydown", slash);
  search.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    e.stopPropagation();
    search.value = filter = "";
    search.blur();
    last && procs(last);
  });
  for (const b of page.querySelectorAll(".phead button")) {
    b.addEventListener("click", () => ((sortBy = b.dataset.sort), last && procs(last)));
  }
  const rows = new Map(); // "pid:start" -> its row; "dpid:start" -> its details
  let last = null, stopped = false;

  // (One at a time: a sample slower than a second had the next ticks given the same one, the
  // charts a point for each. `timed`: the timer's; not while the window isn't shown: nobody's looking.)
  let asking = false;
  async function tick(timed = false) {
    if (asking || (timed === true && document.hidden)) return;
    asking = true;
    const s = await api("/api/load").catch(() => null).finally(() => (asking = false));
    if (stopped || !s) return;
    last = s;
    const add = (k, v) => (history[k].push(v), history[k].length > HISTORY && history[k].shift());
    const g = s.gpu;
    add("gpu", g?.util ?? 0);
    add("vram", g?.memTotal ? (g.memUsed / g.memTotal) * 100 : 0);
    add("cpu", s.cpu.total);
    add("mem", s.mem.total ? (s.mem.used / s.mem.total) * 100 : 0);
    cards(s);
    const live = new Set();
    for (const p of s.procs) {
      const k = `${p.pid}:${p.start}`;
      live.add(k);
      const h = recent.get(k) ?? recent.set(k, { gpu: [], gpuMem: [], cpu: [] }).get(k);
      for (const [f, v] of [["gpu", p.gpu ?? 0], ["gpuMem", p.gpuMem ?? 0], ["cpu", p.cpu]]) {
        h[f].push(v);
        if (h[f].length > SORT_WINDOW) h[f].shift();
      }
    }
    for (const k of recent.keys()) if (!live.has(k)) recent.delete(k);
    for (const c of page.querySelectorAll("canvas.chart")) chart(c);
    procs(s);
  }
  tick();
  const timer = setInterval(() => tick(true), 1000);
  const resize = new ResizeObserver(() => page.querySelectorAll("canvas.chart").forEach(chart));
  resize.observe(page.querySelector(".load"));

  // ---------------------------------------------------------------- the cards

  function cards(s) {
    const g = s.gpu;
    $(".gpu .hero").hidden = $(".gpu .gtiles").hidden = !g;
    $(".no-gpu").hidden = !!g;
    $(".sub").textContent = g?.name ?? "";
    if (g) {
      setRing("gpu", g.util, pct(g.util));
      setTile("vram", g.memTotal ? g.memUsed / g.memTotal : 0, `${bytes(g.memUsed)} <small>of ${bytes(g.memTotal)}</small>`);
      setTile("temp", g.temp == null ? 0 : g.temp / 95, g.temp == null ? "—" : `${g.temp} °C`, g.temp >= 83 ? "hot" : g.temp >= 70 ? "warm" : "");
      setTile("power", g.powerLimit ? g.power / g.powerLimit : 0, g.power == null ? "—" : `${Math.round(g.power)} W${g.powerLimit ? ` <small>of ${Math.round(g.powerLimit)} W</small>` : ""}`);
      setTile("clock", g.clockMax ? g.clock / g.clockMax : 0, g.clock == null ? "—" : `${g.clock} MHz${g.clockMax ? ` <small>of ${g.clockMax}</small>` : ""}`);
      setTile("memclock", g.memClockMax ? g.memClock / g.memClockMax : 0, g.memClock == null ? "—" : `${g.memClock} MHz${g.memClockMax ? ` <small>of ${g.memClockMax}</small>` : ""}`);
      setTile("fan", (g.fan ?? 0) / 100, g.fan == null ? "—" : `${g.fan}%${g.fan === 0 ? " <small>(stopped: cool)</small>" : ""}`);
      setTile("codec", Math.max(g.enc ?? 0, g.dec ?? 0) / 100, `${pct(g.enc)} · ${pct(g.dec)}`);
      const kb = (n) => (n == null ? "—" : n >= 1024 ? `${(n / 1024).toFixed(1)} MB/s` : `${n} kB/s`);
      setTile("pcie", 0, `↑ ${kb(g.pcieTx)} <small>↓ ${kb(g.pcieRx)}</small>`);
    }
    setRing("cpu", s.cpu.total, pct(s.cpu.total));
    $(".loadavg").textContent = s.cpu.load ? `load ${s.cpu.load.map((n) => n.toFixed(2)).join(" · ")}` : "";
    const cores = $(".cores");
    while (cores.children.length < s.cpu.cores.length) {
      cores.insertAdjacentHTML("beforeend", `<div class="core" data-tip=""><i></i></div>`);
    }
    s.cpu.cores.forEach((c, i) => {
      const el = cores.children[i];
      el.firstChild.style.height = `${c}%`;
      el.dataset.tip = `Core ${i}: ${c}%`;
    });
    const m = s.mem;
    setRing("mem", m.total ? (m.used / m.total) * 100 : 0, pct(m.total ? (m.used / m.total) * 100 : 0));
    $(".memline").innerHTML = `<b>${bytes(m.used)}</b> of ${bytes(m.total)} used · ${bytes(m.cached)} cache${m.swapTotal ? ` · swap ${bytes(m.swapUsed)} of ${bytes(m.swapTotal)}` : ""}`;
  }

  function setRing(k, value, label) {
    const r = $(`.ring.${k}`);
    r.style.setProperty("--v", String(Math.max(0, Math.min(100, value ?? 0)) / 100));
    r.querySelector(".arc").classList.toggle("none", !(value >= 0.5)); // (none: no dot of its round end)
    r.querySelector(".v").textContent = label;
  }
  function setTile(k, frac, html, level = "") {
    const t = $(`.gtile.${k}`);
    t.querySelector(".v").innerHTML = html;
    t.querySelector(".bar i").style.width = `${Math.max(0, Math.min(1, frac || 0)) * 100}%`;
    t.dataset.level = level;
  }

  // A chart: its series (the history's: 0..100) over the last two minutes, filled under.
  function chart(c) {
    const w = c.clientWidth, h = c.clientHeight, dpr = devicePixelRatio || 1;
    if (!w || !h) return;
    if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) (c.width = Math.round(w * dpr)), (c.height = Math.round(h * dpr));
    const x = c.getContext("2d");
    x.setTransform(dpr, 0, 0, dpr, 0, 0);
    x.clearRect(0, 0, w, h);
    const css = getComputedStyle(c);
    x.strokeStyle = css.getPropertyValue("--grid").trim() || "rgba(128,128,128,.15)";
    x.lineWidth = 1;
    for (const f of [0.25, 0.5, 0.75]) {
      x.beginPath();
      x.moveTo(0, Math.round(h * f) + 0.5);
      x.lineTo(w, Math.round(h * f) + 0.5);
      x.stroke();
    }
    for (const k of c.dataset.series.split(" ")) {
      const data = history[k], color = css.getPropertyValue(`--c-${k}`).trim() || "#888";
      if (data.length < 2) continue;
      const step = w / (HISTORY - 1), x0 = w - (data.length - 1) * step;
      const y = (v) => h - 2 - (Math.max(0, Math.min(100, v)) / 100) * (h - 4);
      x.beginPath();
      data.forEach((v, i) => (i ? x.lineTo(x0 + i * step, y(v)) : x.moveTo(x0, y(v))));
      x.strokeStyle = color;
      x.lineWidth = 2;
      x.lineJoin = "round";
      x.stroke();
      x.lineTo(w, h);
      x.lineTo(x0, h);
      x.closePath();
      x.fillStyle = color; // (any colour a theme gives, made faint)
      x.globalAlpha = 0.16;
      x.fill();
      x.globalAlpha = 1;
    }
  }

  // ---------------------------------------------------------------- the processes

  // The tree: processes, and systemd's services as rows like them (System services, Your
  // services: each service, its processes under it, matched by their cgroups). Each node: {key,
  // kind: "proc" | "service" | "group", ...}; its children, its own numbers (a process's), its
  // whole's (with its children's); sorted by the last minute's averages.
  function procs(s) {
    for (const b of page.querySelectorAll(".phead button")) b.classList.toggle("on", b.dataset.sort === sortBy);
    const id = (p) => `${p.pid}:${p.start}`;
    const byPid = new Map(s.procs.map((p) => [p.pid, p]));
    const kids = new Map();
    for (const p of s.procs) (kids.get(p.ppid) ?? kids.set(p.ppid, []).get(p.ppid)).push(p);
    const unitKey = (p) => (p.unit ? `${p.unitUser ? "u" : "s"}:${p.unit}` : null);
    // (A process's children: those of its own service, or of none: another service's are under it.)
    const childProcs = (p) => (kids.get(p.pid) ?? []).filter((c) => c.pid !== p.pid && (!unitKey(c) || unitKey(c) === unitKey(p)));
    const procNode = (p) => ({ key: id(p), kind: "proc", p, children: () => childProcs(p).map(procNode) });
    // The services: each with its processes (those whose parent isn't of it).
    const svcProcs = new Map();
    for (const p of s.procs) {
      const k = unitKey(p);
      if (k && p.name !== "systemd") (svcProcs.get(k) ?? svcProcs.set(k, []).get(k)).push(p);
    }
    const described = new Map((s.services ?? []).map((v) => [`${v.user ? "u" : "s"}:${v.unit}`, v]));
    const svcNode = (k) => {
      const [scope, unit] = [k[0], k.slice(2)];
      const ps = svcProcs.get(k) ?? [];
      return { key: `svc:${k}`, kind: "service", unit, user: scope === "u", description: described.get(k)?.description ?? "", children: () => ps.filter((p) => unitKey(byPid.get(p.ppid) ?? {}) !== k).map(procNode) };
    };
    const svcKeys = [...new Set([...svcProcs.keys()])];
    const group = (user) => ({ key: user ? "grp:user" : "grp:system", kind: "group", user, children: () => svcKeys.filter((k) => (k[0] === "u") === user).map(svcNode) });
    // (Started on their own: the children of systemd, the system's or a session's, or of none
    // listed; not a service's. systemd itself not listed: what it started is.)
    const isRoot = (p) => p.name !== "systemd" && !p.unit && (!byPid.has(p.ppid) || byPid.get(p.ppid)?.name === "systemd");
    const roots = () => [...s.procs.filter(isRoot).map(procNode), group(false), group(true)];

    // Numbers: a process's own; a node's with its children's (now, and the last minute's averages).
    const mean = (a) => (a?.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
    const totals = new Map(), avgs = new Map(), kidsOf = new Map();
    const childrenOf = (n) => kidsOf.get(n.key) ?? kidsOf.set(n.key, n.children()).get(n.key);
    const own = (n) => (n.kind === "proc" ? { cpu: n.p.cpu, rss: n.p.rss, gpuMem: n.p.gpuMem ?? 0, gpu: n.p.gpu ?? 0, count: 1 } : { cpu: 0, rss: 0, gpuMem: 0, gpu: 0, count: 0 });
    const total = (n) => {
      if (totals.has(n.key)) return totals.get(n.key);
      const t = own(n);
      totals.set(n.key, t);
      for (const c of childrenOf(n)) {
        const ct = total(c);
        t.cpu += ct.cpu, t.rss += ct.rss, t.gpuMem += ct.gpuMem, t.gpu += ct.gpu, t.count += ct.count;
      }
      return t;
    };
    const avg = (n) => {
      if (avgs.has(n.key)) return avgs.get(n.key);
      const h = n.kind === "proc" ? recent.get(n.key) : null;
      const v = { gpu: mean(h?.gpu), gpuMem: mean(h?.gpuMem), cpu: mean(h?.cpu), rss: n.kind === "proc" ? n.p.rss : 0 };
      avgs.set(n.key, v);
      for (const c of childrenOf(n)) {
        const cv = avg(c);
        v.gpu += cv.gpu, v.gpuMem += cv.gpuMem, v.cpu += cv.cpu, v.rss += cv.rss;
      }
      return v;
    };
    const key = (n) => {
      const v = avg(n);
      return sortBy === "gpu" ? v.gpu * 1e12 + v.gpuMem / MB * 1e3 + v.cpu : sortBy === "gpuMem" ? v.gpuMem * 1e3 + v.gpu : sortBy === "cpu" ? v.cpu : v.rss;
    };
    const sorted = (list) => list.sort((a, b) => key(b) - key(a) || a.key.localeCompare(b.key));

    // What's listed: the tree (an opened node's details, then its children, under it), or what's
    // found (processes and services; opened: their details).
    const out = [];
    if (filter) {
      const found = [
        ...s.procs.filter((p) => p.name !== "systemd" && `${p.name} ${p.display ?? ""} ${p.args} ${p.pid} ${p.note?.title ?? ""} ${p.unit ?? ""}`.toLowerCase().includes(filter)).map(procNode),
        ...svcKeys.map(svcNode).filter((n) => `${n.unit} ${n.description}`.toLowerCase().includes(filter)),
      ];
      for (const n of sorted(found)) {
        out.push({ n, depth: 0, leaf: n.kind === "proc", open: opened.has(n.key) });
        if (opened.has(n.key)) out.push({ n, depth: 1, detail: true });
      }
    } else {
      const walk = (n, depth) => {
        const children = childrenOf(n);
        const open = opened.has(n.key);
        if (n.kind === "group" && !children.length) return;
        out.push({ n, depth, open, children: children.length });
        if (!open) return;
        if (n.kind !== "group") out.push({ n, depth: depth + 1, detail: true });
        for (const c of sorted(children)) walk(c, depth + 1);
      };
      for (const n of sorted(roots())) walk(n, 0);
    }
    const list = $(".prows");
    const seen = new Set();
    const most = { gpu: 100, cpu: Math.max(100, ...out.map(({ n, open }) => (open ? own(n).cpu : total(n).cpu))) };
    out.forEach((item, i) => {
      const { n, depth, open, children, leaf } = item;
      const k = item.detail ? `d${n.key}` : n.key;
      seen.add(k);
      if (item.detail) {
        let d = rows.get(k);
        if (!d) rows.set(k, (d = n.kind === "proc" ? detailPanel(n.p) : servicePanel(n)));
        if (list.children[i] !== d) list.insertBefore(d, list.children[i] ?? null);
        d.style.setProperty("--depth", String(depth));
        d.update(n.kind === "proc" ? n.p : n);
        return;
      }
      let row = rows.get(k);
      if (!row) {
        row = document.createElement("div");
        row.className = `prow ${n.kind}`;
        row.innerHTML = `<span class="name"><button class="caret"></button><b></b><span class="what"></span><span class="args"></span><span class="n"></span></span>
          <span class="cell gpu"><i></i><em></em></span><span class="cell gpuMem"><i></i><em></em></span><span class="cell cpu"><i></i><em></em></span><span class="cell rss"><i></i><em></em></span>`;
        row.querySelector(".caret").addEventListener("click", (e) => {
          e.stopPropagation();
          opened.has(k) ? opened.delete(k) : opened.add(k);
          last && procs(last);
        });
        row.addEventListener("dblclick", () => row.querySelector(".caret").click());
        rows.set(k, row);
      }
      if (list.children[i] !== row) list.insertBefore(row, list.children[i] ?? null);
      const whole = !open && !leaf && children;
      const v = whole ? total(n) : own(n);
      row.style.setProperty("--depth", String(depth));
      row.classList.toggle("open", !!open);
      row.classList.toggle("group", !!whole);
      row.classList.toggle("on-gpu", (v.gpuMem ?? 0) > 0 || (v.gpu ?? 0) > 0);
      row.querySelector(".caret").textContent = open ? "▾" : "▸";
      const what = row.querySelector(".what"), b = row.querySelector("b"), args = row.querySelector(".args");
      if (n.kind === "proc") {
        // (Its name as listed: what it serves or is, where its program's says little; then what it
        // is, or its program's name: processes.js.)
        const p = n.p, shown = p.display || p.name;
        b.textContent = shown;
        what.textContent = p.note?.title && p.note.title !== shown ? p.note.title : shown !== p.name ? p.name : "";
        what.dataset.source = p.note?.source ?? "";
        args.textContent = p.args === p.name ? "" : p.args;
        row.title = `${p.note?.text ? `${p.note.text}\n\n` : ""}pid ${p.pid}${p.user ? ` · ${p.user}` : ""} · ${p.threads} threads${whole ? `\nWith its ${total(n).count - 1} children's shares (open it: each's, and its details)` : "\nOpen it: its details"}`;
      } else if (n.kind === "service") {
        b.textContent = n.description || n.unit;
        what.textContent = n.user ? "your service" : "service";
        what.dataset.source = "service";
        args.textContent = n.unit;
        row.title = `${n.unit}${n.user ? " (yours: systemctl --user)" : ""}\nOpen it: what it is, its log, stop, restart, disable, uninstall`;
      } else {
        const count = children;
        b.textContent = n.user ? "Your services" : "System services";
        what.textContent = "systemd";
        what.dataset.source = "service";
        args.textContent = `${count} service${count === 1 ? "" : "s"} running${n.user ? " (yours: your session's)" : ""}`;
        row.title = n.user ? "Services of yours (systemctl --user): your session's" : "The system's services (systemctl)";
      }
      row.querySelector(".n").textContent = whole ? `+${total(n).count - (n.kind === "proc" ? 1 : 0)}` : "";
      cell(row, "gpu", v.gpu == null || (!v.gpu && !v.gpuMem) ? "" : pct(v.gpu), (v.gpu ?? 0) / most.gpu);
      cell(row, "gpuMem", v.gpuMem ? bytes(v.gpuMem) : "", last?.gpu?.memTotal ? (v.gpuMem ?? 0) / last.gpu.memTotal : 0);
      cell(row, "cpu", v.cpu >= 0.05 ? `${v.cpu.toFixed(1)}%` : "", v.cpu / most.cpu);
      cell(row, "rss", v.rss ? bytes(v.rss) : "", s.mem.total ? v.rss / s.mem.total : 0);
    });
    for (const [k, row] of rows) if (!seen.has(k)) (row.remove(), rows.delete(k));
    for (const k of opened) if (/^\d+:/.test(k) && byPid.get(Number(k.split(":")[0])) && id(byPid.get(Number(k.split(":")[0]))) !== k) opened.delete(k); // (another process at its pid)
  }

  // ---------------------------------------------------------------- a service's details

  // A service, opened: what it is (systemctl show), its package, its actions (the system's: as
  // root, sudo's password asked for by the password box when it wants it), its log.
  function servicePanel(n0) {
    let n = n0, info = null, asked = 0;
    const d = document.createElement("div");
    d.className = "pdetail svc";
    d.innerHTML = `<div class="about"><div class="head"><b class="t"></b><span class="src"></span><span class="grow"></span></div>
        <div class="actions"></div><div class="confirm" hidden></div><div class="msg" hidden></div></div>
      <dl class="facts"></dl><div class="log" hidden><div class="argh">Log <span class="lh"></span><button class="refresh">Again</button><button class="hide">Hide</button></div><pre></pre></div>`;
    const q = (sel) => d.querySelector(sel);
    const say = (text, bad = false) => {
      const m = q(".msg");
      m.hidden = !text;
      m.textContent = text ?? "";
      m.classList.toggle("bad", bad);
    };
    // (Done as root if it's to be: the password asked for, the action tried again.)
    async function withRoot(action, ok) {
      for (;;) {
        try {
          return await action();
        } catch (err) {
          if (err.status !== 401) throw err;
          let message = err.message;
          for (;;) {
            const password = await askPassword(message, { ok });
            if (password === null) throw Object.assign(new Error("Cancelled"), { cancelled: true });
            try {
              await api("/api/sudo", { method: "POST", body: JSON.stringify({ password, why: err.message.split("\n")[0] }) });
              break;
            } catch (wrong) {
              if (wrong.status !== 401) throw wrong;
              message = wrong.message;
            }
          }
        }
      }
    }
    const post = (path, body) => api(path, { method: "POST", body: JSON.stringify(body) });
    async function act(action, label) {
      say(`${label}…`);
      try {
        await withRoot(() => post("/api/load/service", { unit: n.unit, user: n.user, action }), label);
        say(`${label}: done.`);
      } catch (err) {
        say(err.cancelled ? "" : err.message, !err.cancelled);
      }
      ask();
      tick();
    }
    // (Asked first: what it'd do, Yes or No, in the panel.)
    function confirm(text, yes, run) {
      const c = q(".confirm");
      c.hidden = false;
      c.innerHTML = `<span></span><button class="danger yes"></button><button class="no">Cancel</button>`;
      c.querySelector("span").textContent = text;
      c.querySelector(".yes").textContent = yes;
      c.querySelector(".no").onclick = () => (c.hidden = true);
      c.querySelector(".yes").onclick = () => ((c.hidden = true), run());
    }
    async function showLog() {
      const box = q(".log");
      box.hidden = false;
      q(".lh").textContent = "· its last 300 lines";
      q(".log pre").textContent = "…";
      try {
        const { text } = await withRoot(() => api(`/api/load/service-log?unit=${encodeURIComponent(n.unit)}&user=${n.user ? 1 : 0}`), "Show");
        const pre = q(".log pre");
        pre.textContent = text || "(nothing in its log)";
        pre.scrollTop = pre.scrollHeight;
      } catch (err) {
        q(".log pre").textContent = err.cancelled ? "" : err.message;
      }
    }
    q(".refresh").addEventListener("click", showLog);
    q(".hide").addEventListener("click", () => (q(".log").hidden = true));
    async function uninstall() {
      const pkg = info?.package;
      if (!pkg) return;
      say("What would go…");
      try {
        const { packages } = await post("/api/load/uninstall", { package: pkg });
        say("");
        confirm(`Uninstall ${packages.length} package${packages.length === 1 ? "" : "s"}: ${packages.join(", ")}? (pacman -Rns: what only they needed goes too)`, "Uninstall", async () => {
          say(`Uninstalling ${pkg}…`);
          try {
            await withRoot(() => post("/api/load/uninstall", { package: pkg, go: true }), "Uninstall");
            say(`${pkg} uninstalled.`);
          } catch (err) {
            say(err.cancelled ? "" : err.message, !err.cancelled);
          }
          ask();
          tick();
        });
      } catch (err) {
        say(err.message, true);
      }
    }
    function actions() {
      const box = q(".actions");
      const running = info?.active === "active";
      const enabled = /^enabled/.test(info?.enabled ?? "");
      const buttons = [
        running ? ["Stop", () => confirm(`Stop ${n.unit}? (It starts again at the next boot${enabled ? "" : " only if something starts it"}.)`, "Stop", () => act("stop", "Stop"))] : ["Start", () => act("start", "Start")],
        ["Restart", () => act("restart", "Restart")],
        ["Log", showLog],
        enabled ? ["Disable", () => confirm(`Disable ${n.unit}? It won't start at boot (stopping it now: Stop).`, "Disable", () => act("disable", "Disable"))] : /^(disabled|enabled-runtime)/.test(info?.enabled ?? "") ? ["Enable", () => act("enable", "Enable")] : null,
        info?.package ? [`Uninstall ${info.package}`, uninstall] : null,
      ].filter(Boolean);
      const sig = buttons.map((b) => b[0]).join("|");
      if (box.dataset.sig === sig) return;
      box.dataset.sig = sig;
      box.replaceChildren(...buttons.map(([label, fn]) => {
        const b = Object.assign(document.createElement("button"), { textContent: label });
        if (/^(Stop|Disable|Uninstall)/.test(label)) b.classList.add("danger-ish");
        b.addEventListener("click", fn);
        return b;
      }));
    }
    async function ask() {
      asked = Date.now();
      info = await api(`/api/load/service?unit=${encodeURIComponent(n.unit)}&user=${n.user ? 1 : 0}`).catch((err) => (say(`What it is couldn't be asked: ${err.message}`, true), null));
      if (!info) return;
      q(".t").textContent = info.description || n.unit;
      q(".src").textContent = `${n.unit} · ${info.user ? "yours (systemctl --user)" : "the system's"} · ${info.active}${info.sub ? ` (${info.sub})` : ""} · ${info.enabled || "?"} at boot`;
      const rows = [
        ["Running since", info.since], ["Main process", info.mainPid || ""], ["Tasks", info.tasks ?? ""], ["Memory", info.memory ? bytes(info.memory) : ""],
        ["CPU time", info.cpuSeconds != null ? `${info.cpuSeconds.toFixed(1)} s` : ""], ["Restarts", info.restarts || ""], ["Package", info.package ?? "none (a file of its own)"],
        ["Runs", info.exec, "wide mono"], ["Unit file", info.file, "wide mono"], ["Documentation", info.docs, "wide mono"],
      ].filter(([, v]) => v !== "" && v != null);
      q(".facts").innerHTML = rows.map(([k, v, c]) => `<div class="${c ?? ""}"><dt>${k}</dt><dd>${escapeHtml(String(v))}</dd></div>`).join("");
      actions();
    }
    d.update = (now) => {
      n = now;
      if (!info) q(".t").textContent = n.description || n.unit;
      if (!info || Date.now() - asked > 10000) ask();
    };
    return d;
  }

  // ---------------------------------------------------------------- a process's details

  // Its details, under its row: what it is (its note: its own, yours, phil's; yours written
  // here), its numbers, its program and folder, its command line an argument a line (--key=value
  // split; JSON shown indented, coloured; a list of names, one each).
  function detailPanel(p0) {
    const d = document.createElement("div");
    d.className = "pdetail";
    d.innerHTML = `<div class="about"><div class="head"><b class="t"></b><span class="src"></span><span class="grow"></span><button class="note-btn"></button></div>
        <p class="x"></p><ul class="pages"></ul>
        <form class="note-form" hidden>
          <input class="nt" placeholder="What it is (a few words)" spellcheck="false">
          <textarea class="nx" rows="3" placeholder="What it does, why it's there"></textarea>
          <div class="applies">Applies to: <label><input type="checkbox" class="m-exe" checked> the program <code class="exe"></code></label>
            <label><input type="checkbox" class="m-args"> with arguments containing <input class="m-argtext" spellcheck="false"></label></div>
          <div class="actions"><button type="submit" class="primary">Save</button><button type="button" class="remove">Remove my note</button><button type="button" class="cancel">Cancel</button>
            <span class="where"></span></div>
        </form></div>
      <dl class="facts"></dl><div class="argv"><span class="loading">…</span></div>`;
    const q = (sel) => d.querySelector(sel);
    let p = p0, info = null;
    const form = q(".note-form");
    q(".note-btn").addEventListener("click", () => {
      form.hidden = !form.hidden;
      if (form.hidden) return;
      const yours = p.note?.source === "yours";
      q(".nt").value = yours ? p.note.title : "";
      q(".nx").value = yours ? p.note.text : "";
      q(".exe").textContent = p.exe || p.name;
      const distinct = /(?:^|\s)(--(?:type|utility-sub-type)=[\w.-]+|--serve|--term-host)/.exec(p.args)?.[1] ?? "";
      q(".m-argtext").value = distinct;
      q(".m-args").checked = !!distinct;
      q(".remove").hidden = !yours;
      q(".where").textContent = "Kept in ~/.config/phil/process-notes.json";
      q(".nt").focus();
    });
    q(".cancel").addEventListener("click", () => (form.hidden = true));
    const save = async (remove = false) => {
      const match = { ...(q(".m-exe").checked ? (p.exe ? { exe: p.exe } : { name: p.name }) : { name: p.name }), ...(q(".m-args").checked && q(".m-argtext").value.trim() ? { args: q(".m-argtext").value.trim() } : {}) };
      await api("/api/load/note", { method: "POST", body: JSON.stringify({ match, title: remove ? "" : q(".nt").value.trim(), text: remove ? "" : q(".nx").value.trim(), ...(p.note?.source === "yours" ? { index: p.note.index } : {}) }) }).catch(() => {});
      form.hidden = true;
      tick();
    };
    form.addEventListener("submit", (e) => (e.preventDefault(), save()));
    q(".remove").addEventListener("click", () => save(true));

    // (Its facts: asked for as it's opened, and again every 5 s while it's open.)
    let asked = 0;
    async function ask() {
      asked = Date.now();
      info = await api(`/api/load/process?pid=${p.pid}`).catch(() => null);
      if (info && info.start !== p.start) info = null; // (another process at its pid now)
      facts();
    }
    function facts() {
      const f = q(".facts");
      if (!info) return void (q(".argv").innerHTML = `<span class="loading">It's gone, or not to be read (another user's).</span>`);
      const ago = info.started ? since(Date.now() - info.started) : "";
      const rows = [
        ["PID", `${info.pid}`], ["Parent", `${info.ppid}`], ["User", info.user], ["Started", info.started ? `${when(info.started)} · ${ago} ago` : ""],
        ["Threads", info.threads ?? ""], ["Open files", info.files ?? ""], ["Memory at most", bytes(info.peak)], ["In swap", info.swap ? bytes(info.swap) : ""],
        ["Program", info.exe, "wide mono"], ["Folder", info.cwd, "wide mono"],
      ].filter(([, v]) => v !== "" && v != null);
      f.innerHTML = rows.map(([k, v, c]) => `<div class="${c ?? ""}"><dt>${k}</dt><dd>${escapeHtml(String(v))}</dd></div>`).join("");
      argv(info.args);
    }
    async function argv(args) {
      const box = q(".argv");
      const { highlightLines } = await syntax();
      const json = (text) => {
        const t = text.trim();
        if (!/^[[{]/.test(t)) return null;
        try {
          return `<pre class="json">${highlightLines(JSON.stringify(JSON.parse(t), null, 2), "json").join("\n")}</pre>`;
        } catch {
          return null;
        }
      };
      const value = (v) => json(v) ?? (/^[^\s,]+(,[^\s,]+){3,}$/.test(v) ? `<span class="items">${v.split(",").map((x) => `<code>${escapeHtml(x)}</code>`).join("")}</span>` : `<code>${escapeHtml(v)}</code>`);
      const out = [`<div class="arg prog"><span class="k">program</span><span class="v"><code>${escapeHtml(args[0] ?? "")}</code></span></div>`];
      for (let i = 1; i < args.length; i++) {
        const a = args[i], m = /^(--?[^=\s]+)=([\s\S]*)$/.exec(a);
        if (m) out.push(`<div class="arg"><span class="k">${escapeHtml(m[1])}</span><span class="v">${value(m[2])}</span></div>`);
        else if (/^--?[\w-]+$/.test(a) && i + 1 < args.length && !/^-/.test(args[i + 1]) && /^--/.test(a)) {
          out.push(`<div class="arg"><span class="k">${escapeHtml(a)}</span><span class="v">${value(args[++i])}</span></div>`);
        } else if (/^-/.test(a)) out.push(`<div class="arg"><span class="k">${escapeHtml(a)}</span><span class="v"></span></div>`);
        else out.push(`<div class="arg"><span class="k pos">${i}</span><span class="v">${value(a)}</span></div>`);
      }
      box.innerHTML = `<div class="argh">Command line <span>· ${args.length - 1} argument${args.length === 2 ? "" : "s"}</span></div>${out.join("")}`;
    }
    d.update = (now) => {
      p = now;
      const n = p.note;
      q(".t").textContent = n?.title || p.name;
      q(".src").textContent = n ? { self: "as it says itself", yours: "your note", phil: "phil's description", described: "described as it was started", within: "part of a described process" }[n.source] ?? "" : "nothing known of it: note it";
      q(".x").textContent = n?.text ?? "";
      q(".x").hidden = !n?.text;
      const pages = q(".pages");
      const html = (n?.pages ?? []).map((pg) => `<li><span class="kind">${pg.web ? "web page" : "the window's own page"}</span> ${escapeHtml(pg.url)}</li>`).join("");
      if (pages.dataset.html !== html) (pages.innerHTML = html), (pages.dataset.html = html);
      q(".note-btn").textContent = n?.source === "yours" ? "Edit my note" : "Note it";
      if (!info || Date.now() - asked > 5000) ask();
    };
    return d;
  }

  function cell(row, k, text, frac) {
    const c = row.querySelector(`.cell.${k}`);
    c.querySelector("em").textContent = text;
    c.querySelector("i").style.width = `${Math.max(0, Math.min(1, frac || 0)) * 100}%`;
  }

  return () => {
    stopped = true;
    removeEventListener("keydown", slash);
    clearInterval(timer);
    resize.disconnect();
  };
}

let syntaxModule = null; // (phil's highlighter: loaded when a command line's first shown)
const syntax = () => (syntaxModule ??= import("../engine/ui/syntax.js"));
const escapeHtml = (t) => t.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
// (Today's: its time; another day's: its date too.)
const when = (t) => (new Date(t).toDateString() === new Date().toDateString() ? new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : new Date(t).toLocaleString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }));
const since = (ms) => {
  const m = Math.floor(ms / 60000), h = Math.floor(m / 60), d = Math.floor(h / 24);
  return d ? `${d} d ${h % 24} h` : h ? `${h} h ${m % 60} min` : m ? `${m} min` : `${Math.floor(ms / 1000)} s`;
};

const ring = (k, label) => `<div class="ring ${k}"><svg viewBox="0 0 120 120"><circle class="track" cx="60" cy="60" r="50"/><circle class="arc" cx="60" cy="60" r="50" pathLength="100"/></svg><div class="in"><span class="v">—</span><span class="l">${label}</span></div></div>`;
const tile = (k, label) => `<div class="gtile ${k}"><span class="l">${label}</span><span class="v">—</span><span class="bar"><i></i></span></div>`;
