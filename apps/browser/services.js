// systemd's services, for the System load page: what one is (systemctl show), its package (pacman),
// its log (journalctl), and what's done to it: stopped, started, restarted, enabled, disabled,
// its package uninstalled. The system's need root: sudo, phil's one way (apps/phil/sudo.js: a
// 401 when it wants the password, the page's password box asks, and it's tried again); a user's
// don't (systemctl --user).

import { httpError } from "../../engine/http.js";
import { requireSudo, sudo, sudoWanted } from "../phil/sudo.js";

const UNIT = /^[\w@.:\\-]+\.service$/;
const PACKAGE = /^[\w@.+-]+$/;

const run = async (cmd, args) => {
  const out = await new Deno.Command(cmd, { args, stdin: "null", stdout: "piped", stderr: "piped" }).output().catch(() => null);
  const d = new TextDecoder();
  return { ok: !!out?.success, stdout: d.decode(out?.stdout ?? new Uint8Array()), stderr: d.decode(out?.stderr ?? new Uint8Array()) };
};

function check(unit) {
  if (!UNIT.test(unit ?? "")) throw httpError(400, "Not a service's name");
}

/** What `unit` is: its state, when it started, what it uses, its file, its package. */
export async function serviceInfo(unit, user) {
  check(unit);
  const props = ["Description", "ActiveState", "SubState", "UnitFileState", "FragmentPath", "MainPID", "ActiveEnterTimestamp", "MemoryCurrent", "CPUUsageNSec", "TasksCurrent", "NRestarts", "Documentation", "ExecStart"];
  const out = await run("systemctl", [...(user ? ["--user"] : []), "show", unit, ...props.map((p) => `--property=${p}`)]);
  const info = Object.fromEntries(out.stdout.split("\n").filter(Boolean).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
  // (Its package: the one its unit file's from, if any.)
  let pkg = null;
  if (info.FragmentPath) {
    const owner = await run("pacman", ["-Qqo", info.FragmentPath]);
    if (owner.ok) pkg = owner.stdout.trim().split("\n")[0] || null;
  }
  const num = (v) => (/^\d+$/.test(v ?? "") ? Number(v) : null);
  return {
    unit, user, description: info.Description ?? "", active: info.ActiveState ?? "", sub: info.SubState ?? "", enabled: info.UnitFileState ?? "",
    file: info.FragmentPath ?? "", mainPid: num(info.MainPID), since: info.ActiveEnterTimestamp ?? "", memory: num(info.MemoryCurrent),
    cpuSeconds: num(info.CPUUsageNSec) === null ? null : num(info.CPUUsageNSec) / 1e9, tasks: num(info.TasksCurrent), restarts: num(info.NRestarts),
    exec: (/argv\[\]=([^;]*)/.exec(info.ExecStart ?? "")?.[1] ?? "").trim(), docs: info.Documentation ?? "", package: pkg,
  };
}

/** `action` done to `unit` (stop, start, restart, enable, disable): the system's as root. */
export async function serviceAction(unit, user, action) {
  check(unit);
  if (!["stop", "start", "restart", "enable", "disable"].includes(action)) throw httpError(400, "No such action");
  if (user) {
    const out = await run("systemctl", ["--user", action, unit]);
    if (!out.ok) throw httpError(500, out.stderr.trim() || `systemctl ${action} failed`);
    return { ok: true };
  }
  const out = await sudo(["systemctl", action, unit]);
  if (sudoWanted(out.stderr)) await requireSudo(`To ${action} ${unit}, a system service, needs root.`);
  if (!out.ok) throw httpError(500, out.stderr.trim() || `systemctl ${action} failed`);
  return { ok: true };
}

/** `unit`'s log, its last `lines` lines (the journal's, as journalctl says them). */
export async function serviceLog(unit, user, lines = 300) {
  check(unit);
  const n = String(Math.max(10, Math.min(5000, Number(lines) || 300)));
  const args = [...(user ? ["--user-unit", unit] : ["-u", unit]), "-n", n, "--no-pager", "-o", "short-iso", "--no-hostname"];
  let out = await run("journalctl", args);
  if (!out.ok && !user) {
    out = await sudo(["journalctl", ...args]); // (the system's journal: root's, if this user can't read it)
    if (sudoWanted(out.stderr)) await requireSudo(`Reading ${unit}'s log needs root.`);
  }
  return { text: out.stdout || out.stderr };
}

/**
 * Uninstalling `pkg`: without `go`, what would go (pacman -Rns's list, nothing done); with it, done
 * (as root: sudo). pacman refuses if another package needs it: its reason said.
 */
export async function uninstallPackage(pkg, go = false) {
  if (!PACKAGE.test(pkg ?? "")) throw httpError(400, "Not a package's name");
  if (!go) {
    const plan = await run("pacman", ["-Rs", "--print", "--print-format", "%n %v", pkg]); // (-n, configs kept or not: no matter for the list, and --print refuses it)
    if (!plan.ok) throw httpError(409, (plan.stderr || plan.stdout).trim() || "pacman won't remove it");
    return { packages: plan.stdout.trim().split("\n").filter(Boolean) };
  }
  const out = await sudo(["pacman", "-Rns", "--noconfirm", pkg], { ms: 300_000 });
  if (sudoWanted(out.stderr)) await requireSudo(`Uninstalling ${pkg} needs root.`);
  if (!out.ok) throw httpError(500, (out.stderr || out.stdout).trim() || "pacman failed");
  return { ok: true, output: out.stdout };
}
