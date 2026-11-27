// The load page (browser:load): the system's load, the GPU's first: its load and memory over the
// last two minutes, how hot, how hungry, how fast; the CPU's (each core's) and memory's; then the
// processes, a tree: each that's started on its own (a child of the system's or the session's
// systemd), its children's shares in its own till it's opened. From /api/load (load.js), every
// second while it's shown. Its elements made once, then changed in place as the numbers change.

const HISTORY = 120; // samples (seconds) in the charts
const history = { gpu: [], vram: [], cpu: [], mem: [] }; // (kept while the browser's open: the page shown again, its charts as they were)
const opened = new Set(); // the processes opened (pids)
let sortBy = "gpu", filter = "";

const GB = 1024 ** 3, MB = 1024 ** 2;
const bytes = (n) => (n == null ? "—" : n >= GB ? `${(n / GB).toFixed(1)} GB` : n >= MB ? `${Math.round(n / MB)} MB` : `${Math.round(n / 1024)} kB`);
const pct = (n) => (n == null ? "—" : `${Math.round(n)}%`);

/** The page in `page`; what it does stopped by the function it returns (another page shown). */
export function loadPage(page, { api }) {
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
      <div class="phead"><span class="name">Process</span><button data-sort="gpu">GPU</button><button data-sort="gpuMem">GPU memory</button><button data-sort="cpu">CPU</button><button data-sort="rss">Memory</button></div>
      <div class="prows"></div>
    </section>
  </div>`;
  const $ = (s) => page.querySelector(s);
  const search = $(".ptools input");
  search.value = filter;
  search.addEventListener("input", () => ((filter = search.value.trim().toLowerCase()), last && procs(last)));
  for (const b of page.querySelectorAll(".phead button")) {
    b.addEventListener("click", () => ((sortBy = b.dataset.sort), last && procs(last)));
  }
  const rows = new Map(); // pid -> its row
  let last = null, stopped = false;

  async function tick() {
    const s = await api("/api/load").catch(() => null);
    if (stopped || !s) return;
    last = s;
    const add = (k, v) => (history[k].push(v), history[k].length > HISTORY && history[k].shift());
    const g = s.gpu;
    add("gpu", g?.util ?? 0);
    add("vram", g?.memTotal ? (g.memUsed / g.memTotal) * 100 : 0);
    add("cpu", s.cpu.total);
    add("mem", s.mem.total ? (s.mem.used / s.mem.total) * 100 : 0);
    cards(s);
    for (const c of page.querySelectorAll("canvas.chart")) chart(c);
    procs(s);
  }
  tick();
  const timer = setInterval(tick, 1000);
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

  function procs(s) {
    for (const b of page.querySelectorAll(".phead button")) b.classList.toggle("on", b.dataset.sort === sortBy);
    const byPid = new Map(s.procs.map((p) => [p.pid, p]));
    const kids = new Map();
    for (const p of s.procs) {
      if (!kids.has(p.ppid)) kids.set(p.ppid, []);
      kids.get(p.ppid).push(p);
    }
    // (Started on their own: the children of the system's systemd, of a session's, or of none here.)
    // (systemd itself, the system's or a session's, not listed: what it started is.)
    const isRoot = (p) => p.name !== "systemd" && (!byPid.has(p.ppid) || byPid.get(p.ppid)?.name === "systemd");
    const sums = new Map();
    const total = (p) => {
      if (sums.has(p.pid)) return sums.get(p.pid);
      const t = { cpu: p.cpu, rss: p.rss, gpuMem: p.gpuMem ?? 0, gpu: p.gpu ?? 0, count: 0 };
      sums.set(p.pid, t);
      for (const c of kids.get(p.pid) ?? []) {
        if (c.pid === p.pid) continue;
        const ct = total(c);
        t.cpu += ct.cpu, t.rss += ct.rss, t.gpuMem += ct.gpuMem, t.gpu += ct.gpu, t.count += 1 + ct.count;
      }
      return t;
    };
    const key = (p, open) => {
      const v = open ? { cpu: p.cpu, rss: p.rss, gpuMem: p.gpuMem ?? 0, gpu: p.gpu ?? 0 } : total(p);
      return sortBy === "gpu" ? v.gpu * 1e12 + v.gpuMem / MB * 1e3 + v.cpu : sortBy === "gpuMem" ? v.gpuMem * 1e3 + v.gpu : sortBy === "cpu" ? v.cpu : v.rss;
    };
    const sorted = (list) => list.sort((a, b) => key(b, false) - key(a, false) || a.pid - b.pid);
    // What's listed: the tree (each opened one's children under it), or the processes found.
    const out = [];
    if (filter) {
      for (const p of sorted(s.procs.filter((p) => p.name !== "systemd" && `${p.name} ${p.args} ${p.pid}`.toLowerCase().includes(filter)))) out.push({ p, depth: 0, leaf: true });
    } else {
      const walk = (p, depth) => {
        const children = (kids.get(p.pid) ?? []).filter((c) => c.pid !== p.pid);
        const open = opened.has(p.pid) && children.length > 0;
        out.push({ p, depth, open, children: children.length });
        if (open) for (const c of sorted(children)) walk(c, depth + 1);
      };
      for (const p of sorted(s.procs.filter(isRoot))) walk(p, 0);
    }
    const list = $(".prows");
    const seen = new Set();
    const most = { gpu: 100, cpu: Math.max(100, ...out.map(({ p, open }) => (open ? p.cpu : total(p).cpu))) };
    out.forEach((item, i) => {
      const { p, depth, open, children, leaf } = item;
      seen.add(p.pid);
      let row = rows.get(p.pid);
      if (!row) {
        row = document.createElement("div");
        row.className = "prow";
        row.innerHTML = `<span class="name"><button class="caret"></button><b></b><span class="args"></span><span class="n"></span></span>
          <span class="cell gpu"><i></i><em></em></span><span class="cell gpuMem"><i></i><em></em></span><span class="cell cpu"><i></i><em></em></span><span class="cell rss"><i></i><em></em></span>`;
        row.querySelector(".caret").addEventListener("click", (e) => {
          e.stopPropagation();
          const pid = Number(row.dataset.pid);
          opened.has(pid) ? opened.delete(pid) : opened.add(pid);
          last && procs(last);
        });
        row.addEventListener("dblclick", () => row.querySelector(".caret").click());
        rows.set(p.pid, row);
      }
      if (list.children[i] !== row) list.insertBefore(row, list.children[i] ?? null);
      row.dataset.pid = String(p.pid);
      const v = open || leaf || !children ? { cpu: p.cpu, rss: p.rss, gpuMem: p.gpuMem, gpu: p.gpu } : total(p);
      row.style.setProperty("--depth", String(depth));
      row.classList.toggle("open", !!open);
      row.classList.toggle("group", !open && !!children && !leaf);
      row.classList.toggle("on-gpu", (v.gpuMem ?? 0) > 0 || (v.gpu ?? 0) > 0);
      const caret = row.querySelector(".caret");
      caret.classList.toggle("none", !children || !!leaf);
      caret.textContent = open ? "▾" : "▸";
      row.querySelector("b").textContent = p.name;
      row.querySelector(".args").textContent = p.args === p.name ? "" : p.args;
      row.querySelector(".n").textContent = children && !open && !leaf ? `+${total(p).count}` : "";
      row.title = `${p.args}\npid ${p.pid}${p.user ? ` · ${p.user}` : ""} · ${p.threads} threads${children && !open && !leaf ? `\nWith its ${total(p).count} children's shares (open it: each's)` : ""}`;
      cell(row, "gpu", v.gpu == null || (!v.gpu && !v.gpuMem) ? "" : pct(v.gpu), (v.gpu ?? 0) / most.gpu);
      cell(row, "gpuMem", v.gpuMem ? bytes(v.gpuMem) : "", last?.gpu?.memTotal ? (v.gpuMem ?? 0) / last.gpu.memTotal : 0);
      cell(row, "cpu", v.cpu >= 0.05 ? `${v.cpu.toFixed(1)}%` : "", v.cpu / most.cpu);
      cell(row, "rss", bytes(v.rss), s.mem.total ? v.rss / s.mem.total : 0);
    });
    for (const [pid, row] of rows) if (!seen.has(pid)) (row.remove(), rows.delete(pid));
  }

  function cell(row, k, text, frac) {
    const c = row.querySelector(`.cell.${k}`);
    c.querySelector("em").textContent = text;
    c.querySelector("i").style.width = `${Math.max(0, Math.min(1, frac || 0)) * 100}%`;
  }

  return () => {
    stopped = true;
    clearInterval(timer);
    resize.disconnect();
  };
}

const ring = (k, label) => `<div class="ring ${k}"><svg viewBox="0 0 120 120"><circle class="track" cx="60" cy="60" r="50"/><circle class="arc" cx="60" cy="60" r="50" pathLength="100"/></svg><div class="in"><span class="v">—</span><span class="l">${label}</span></div></div>`;
const tile = (k, label) => `<div class="gtile ${k}"><span class="l">${label}</span><span class="v">—</span><span class="bar"><i></i></span></div>`;
