// The system's load, for the browser's load page (browser:load): the GPU's above all (NVIDIA's,
// by NVML, libnvidia-ml: what nvtop reads), the CPU's, memory, and each process's share: its CPU,
// its memory, its GPU memory and load. Sampled when asked (the page, every second), each rate
// since the sample before.
//
// /proc is read by `cat` (one for all of it): the installed engine may not read it itself (its
// permissions: not all of them). What each process is: processes.js.

import { createDescriber } from "./processes.js";

// ---------------------------------------------------------------- NVML

const NVML_SYMBOLS = {
  nvmlInit_v2: { parameters: [], result: "i32" },
  nvmlDeviceGetHandleByIndex_v2: { parameters: ["u32", "buffer"], result: "i32" },
  nvmlDeviceGetName: { parameters: ["pointer", "buffer", "u32"], result: "i32" },
  nvmlDeviceGetUtilizationRates: { parameters: ["pointer", "buffer"], result: "i32" },
  nvmlDeviceGetMemoryInfo: { parameters: ["pointer", "buffer"], result: "i32" },
  nvmlDeviceGetTemperature: { parameters: ["pointer", "u32", "buffer"], result: "i32" },
  nvmlDeviceGetPowerUsage: { parameters: ["pointer", "buffer"], result: "i32" },
  nvmlDeviceGetEnforcedPowerLimit: { parameters: ["pointer", "buffer"], result: "i32", optional: true },
  nvmlDeviceGetClockInfo: { parameters: ["pointer", "u32", "buffer"], result: "i32" },
  nvmlDeviceGetMaxClockInfo: { parameters: ["pointer", "u32", "buffer"], result: "i32" },
  nvmlDeviceGetFanSpeed: { parameters: ["pointer", "buffer"], result: "i32", optional: true },
  nvmlDeviceGetEncoderUtilization: { parameters: ["pointer", "buffer", "buffer"], result: "i32", optional: true },
  nvmlDeviceGetDecoderUtilization: { parameters: ["pointer", "buffer", "buffer"], result: "i32", optional: true },
  nvmlDeviceGetPcieThroughput: { parameters: ["pointer", "u32", "buffer"], result: "i32", optional: true },
  nvmlDeviceGetGraphicsRunningProcesses_v3: { parameters: ["pointer", "buffer", "buffer"], result: "i32", optional: true },
  nvmlDeviceGetComputeRunningProcesses_v3: { parameters: ["pointer", "buffer", "buffer"], result: "i32", optional: true },
  nvmlDeviceGetProcessUtilization: { parameters: ["pointer", "buffer", "buffer", "u64"], result: "i32", optional: true },
};
const INSUFFICIENT_SIZE = 7;
const NOT_AVAILABLE = 0xffffffffffffffffn;

// NVML and the first GPU, once (null: none, or no NVIDIA driver).
let nvml;
function gpuDevice() {
  if (nvml !== undefined) return nvml;
  nvml = null;
  try {
    const lib = Deno.dlopen("libnvidia-ml.so.1", NVML_SYMBOLS).symbols;
    if (lib.nvmlInit_v2() !== 0) return null;
    const slot = new BigUint64Array(1);
    if (lib.nvmlDeviceGetHandleByIndex_v2(0, slot) !== 0) return null;
    const device = Deno.UnsafePointer.create(slot[0]);
    const name = new Uint8Array(96);
    lib.nvmlDeviceGetName(device, name, name.length);
    nvml = { lib, device, name: new TextDecoder().decode(name.subarray(0, name.indexOf(0))), seen: 0n };
  } catch { /* no NVIDIA GPU here */ }
  return nvml;
}

// A u32 that NVML writes (null: it couldn't: that card hasn't it).
function u32(fn, ...args) {
  if (!fn) return null;
  const out = new Uint32Array(1);
  return fn(...args, out) === 0 ? out[0] : null;
}

// The processes on the GPU: pid -> its memory (bytes, null: not told), graphics' and compute's.
function gpuProcesses(g) {
  const used = new Map();
  for (const fn of [g.lib.nvmlDeviceGetGraphicsRunningProcesses_v3, g.lib.nvmlDeviceGetComputeRunningProcesses_v3]) {
    if (!fn) continue;
    for (let cap = 64; cap <= 4096; cap *= 4) {
      const count = new Uint32Array([cap]), buf = new ArrayBuffer(24 * cap);
      const r = fn(g.device, count, new Uint8Array(buf));
      if (r === INSUFFICIENT_SIZE) continue;
      if (r !== 0) break;
      const v = new DataView(buf);
      for (let i = 0; i < count[0]; i++) {
        const pid = v.getUint32(i * 24, true), mem = v.getBigUint64(i * 24 + 8, true);
        const bytes = mem === NOT_AVAILABLE ? null : Number(mem);
        used.set(pid, Math.max(used.get(pid) ?? 0, bytes ?? 0) || bytes);
      }
      break;
    }
  }
  return used;
}

// Each process's share of the GPU since the sample before (pid -> {sm, mem, enc, dec}, percent).
function gpuShares(g) {
  const shares = new Map();
  const fn = g.lib.nvmlDeviceGetProcessUtilization;
  if (!fn) return shares;
  for (let cap = 64; cap <= 4096; cap *= 4) {
    const count = new Uint32Array([cap]), buf = new ArrayBuffer(32 * cap);
    const r = fn(g.device, new Uint8Array(buf), count, g.seen);
    if (r === INSUFFICIENT_SIZE) continue;
    if (r !== 0) return shares; // (6, not found: none since)
    const v = new DataView(buf);
    let last = g.seen;
    for (let i = 0; i < count[0]; i++) {
      const o = i * 32, pid = v.getUint32(o, true), at = v.getBigUint64(o + 8, true);
      if (at > last) last = at;
      const s = shares.get(pid) ?? { sm: 0, mem: 0, enc: 0, dec: 0 };
      s.sm = Math.max(s.sm, v.getUint32(o + 16, true));
      s.mem = Math.max(s.mem, v.getUint32(o + 20, true));
      s.enc = Math.max(s.enc, v.getUint32(o + 24, true));
      s.dec = Math.max(s.dec, v.getUint32(o + 28, true));
      shares.set(pid, s);
    }
    g.seen = last;
    return shares;
  }
  return shares;
}

function gpuSample() {
  const g = gpuDevice();
  if (!g) return null;
  const { lib, device } = g;
  const util = new Uint32Array(2), mem = new BigUint64Array(3);
  const busy = lib.nvmlDeviceGetUtilizationRates(device, util) === 0;
  const memOk = lib.nvmlDeviceGetMemoryInfo(device, mem) === 0;
  const pair = (fn) => {
    if (!fn) return null;
    const a = new Uint32Array(1), b = new Uint32Array(1);
    return fn(device, a, b) === 0 ? a[0] : null;
  };
  const power = u32(lib.nvmlDeviceGetPowerUsage, device);
  const limit = u32(lib.nvmlDeviceGetEnforcedPowerLimit, device);
  const pcie = (which) => u32(lib.nvmlDeviceGetPcieThroughput, device, which); // KB/s
  return {
    name: g.name,
    util: busy ? util[0] : null,
    memBusy: busy ? util[1] : null, // (how busy its memory's bus is: not how full)
    memUsed: memOk ? Number(mem[2]) : null,
    memTotal: memOk ? Number(mem[0]) : null,
    temp: u32(lib.nvmlDeviceGetTemperature, device, 0),
    power: power === null ? null : power / 1000,
    powerLimit: limit === null ? null : limit / 1000,
    clock: u32(lib.nvmlDeviceGetClockInfo, device, 0),
    clockMax: u32(lib.nvmlDeviceGetMaxClockInfo, device, 0),
    memClock: u32(lib.nvmlDeviceGetClockInfo, device, 2),
    memClockMax: u32(lib.nvmlDeviceGetMaxClockInfo, device, 2),
    fan: u32(lib.nvmlDeviceGetFanSpeed, device),
    enc: pair(lib.nvmlDeviceGetEncoderUtilization),
    dec: pair(lib.nvmlDeviceGetDecoderUtilization),
    pcieTx: pcie(0),
    pcieRx: pcie(1),
    processes: gpuProcesses(g),
    shares: gpuShares(g),
  };
}

// ---------------------------------------------------------------- /proc

const TICKS = 100; // (USER_HZ: Linux's, everywhere now)
const PAGE = 4096;

async function readProc() {
  const out = await new Deno.Command("sh", {
    args: ["-c", "cat /proc/stat /proc/meminfo /proc/loadavg; echo @@@; cat /proc/[0-9]*/stat 2>/dev/null; echo @@@; ps -eo pid=,user=,args= -ww; echo @@@; grep -H '' /proc/[0-9]*/cgroup 2>/dev/null"],
    stdin: "null", stdout: "piped", stderr: "null",
  }).output();
  const [sys, stats, ps, cgroups] = new TextDecoder().decode(out.stdout).split("@@@\n");
  return { sys: sys ?? "", stats: stats ?? "", ps: ps ?? "", cgroups: cgroups ?? "" };
}

// Each process's systemd service (its cgroup's last part, a .service: "NetworkManager.service"),
// and whether it's a user's (under user@<uid>.service): pid -> {unit, user}. Daemons only.
function parseCgroups(text) {
  const units = new Map();
  for (const line of text.split("\n")) {
    const m = /^\/proc\/(\d+)\/cgroup:0::(.*)$/.exec(line);
    if (!m) continue;
    const last = m[2].split("/").pop();
    // (Not apps launched (app.slice: uwsm's, their own units), nor the desktop session's own
    // service (wayland-wm@: Hyprland, and all it started): those stay in the tree as processes.)
    if (!last.endsWith(".service") || m[2].includes("/app.slice/") || last.startsWith("wayland-wm@")) continue;
    units.set(Number(m[1]), { unit: last, user: m[2].includes("/user@") });
  }
  return units;
}

// The services running, and what they say they are (systemctl's list, the system's and the
// user's; again every 5 s at most).
let services = { at: 0, list: [] };
async function runningServices() {
  if (Date.now() - services.at < 5000) return services.list;
  const list = [];
  for (const user of [false, true]) {
    const out = await new Deno.Command("systemctl", { args: [...(user ? ["--user"] : []), "list-units", "--type=service", "--state=running", "--no-legend", "--plain"], stdin: "null", stdout: "piped", stderr: "null" }).output().catch(() => null);
    for (const line of new TextDecoder().decode(out?.stdout ?? new Uint8Array()).split("\n")) {
      const m = /^(\S+\.service)\s+\S+\s+\S+\s+\S+\s*(.*)$/.exec(line);
      if (m) list.push({ unit: m[1], user, description: m[2] });
    }
  }
  services = { at: Date.now(), list };
  return list;
}

function parseSys(text) {
  const cpus = [], mem = {};
  let load = null;
  for (const line of text.split("\n")) {
    const m = /^(cpu\d*)\s+(.*)$/.exec(line);
    if (m) {
      const n = m[2].trim().split(/\s+/).map(Number);
      const idle = n[3] + (n[4] || 0), total = n.slice(0, 8).reduce((a, b) => a + b, 0);
      cpus.push({ name: m[1], idle, total });
      continue;
    }
    const k = /^(\w+):\s+(\d+)\s*kB/.exec(line);
    if (k) mem[k[1]] = Number(k[2]) * 1024;
    else if (/^\d+\.\d+ \d+\.\d+ \d+\.\d+/.test(line)) load = line.split(" ").slice(0, 3).map(Number);
  }
  return { cpus, mem, load };
}

function parseStats(text) {
  const procs = new Map();
  for (const line of text.split("\n")) {
    const open = line.indexOf(" ("), close = line.lastIndexOf(")");
    if (open < 0 || close < open) continue;
    const pid = Number(line.slice(0, open)), name = line.slice(open + 2, close);
    const f = line.slice(close + 2).split(" ");
    procs.set(pid, { pid, name, state: f[0], ppid: Number(f[1]), ticks: Number(f[11]) + Number(f[12]), threads: Number(f[17]), start: Number(f[19]), rss: Number(f[21]) * PAGE });
  }
  return procs;
}

// ---------------------------------------------------------------- samples

export function createLoad() {
  let before = null; // {at, cpus, procs}
  const describer = createDescriber();
  let last = null, pending = null;

  async function take() {
    const at = performance.now();
    const [{ sys, stats, ps, cgroups }, gpu, running] = await Promise.all([readProc(), Promise.resolve().then(gpuSample).catch(() => null), runningServices()]);
    const units = parseCgroups(cgroups);
    const { cpus, mem, load } = parseSys(sys);
    const procs = parseStats(stats);
    const secs = before ? (at - before.at) / 1000 : 0;
    // The CPU's: all of it, and each core (busy, 0..100, since the sample before).
    const busy = (c, i) => {
      const was = before?.cpus[i];
      if (!was || c.total <= was.total) return 0;
      return Math.max(0, Math.min(100, (1 - (c.idle - was.idle) / (c.total - was.total)) * 100));
    };
    const cpuAll = cpus.map(busy);
    // Each process: its command line and user (ps), its CPU since (100: a whole core).
    const users = new Map();
    for (const line of ps.split("\n")) {
      const m = /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(line);
      if (m) users.set(Number(m[1]), { user: m[2], args: m[3] });
    }
    const list = [];
    for (const p of procs.values()) {
      if (p.pid === 2 || p.ppid === 2) continue; // (the kernel's threads)
      const was = before?.procs.get(p.pid);
      const cpu = was && was.start === p.start && secs > 0 ? Math.max(0, ((p.ticks - was.ticks) / TICKS / secs) * 100) : 0;
      const u = users.get(p.pid);
      const share = gpu?.shares.get(p.pid);
      list.push({
        pid: p.pid, ppid: p.ppid, start: p.start, name: p.name, unit: units.get(p.pid)?.unit ?? null, unitUser: units.get(p.pid)?.user ?? false, args: u?.args ?? p.name, user: u?.user ?? "", threads: p.threads,
        cpu: Math.round(cpu * 10) / 10, rss: p.rss,
        gpuMem: gpu?.processes.get(p.pid) ?? null, gpu: share ? share.sm : null, gpuEnc: share?.enc ?? null, gpuDec: share?.dec ?? null,
      });
    }
    before = { at, cpus, procs };
    await describer.describe(list);
    const { processes: _p, shares: _s, ...card } = gpu ?? {};
    return {
      at: Date.now(),
      cpu: { total: Math.round(cpuAll[0] ?? 0), cores: cpuAll.slice(1).map(Math.round), load },
      mem: {
        total: mem.MemTotal ?? 0, used: (mem.MemTotal ?? 0) - (mem.MemAvailable ?? 0), cached: (mem.Cached ?? 0) + (mem.Buffers ?? 0),
        swapTotal: mem.SwapTotal ?? 0, swapUsed: (mem.SwapTotal ?? 0) - (mem.SwapFree ?? 0),
      },
      gpu: gpu ? card : null,
      services: running,
      procs: list,
    };
  }

  return {
    /** The load now (taken at most once a 0.8 s: two windows asking share one). */
    sample() {
      if (last && Date.now() - last.at < 800) return Promise.resolve(last);
      pending ??= take().then((s) => (last = s)).finally(() => (pending = null));
      return pending;
    },
  };
}
