/**
 * Host metrics. /proc/stat, /proc/meminfo and /proc/loadavg are not namespaced, so inside the container they
 * describe the whole machine. /sys (read-only in containers) gives temperatures and the power supply.
 */
import { existsSync, readdirSync, readFileSync, statfsSync } from "node:fs";

export interface CpuTimes {
  idle: number;
  total: number;
}

export interface HostSample {
  cpu: number | null;
  load1: number | null;
  memUsed: number | null;
  memTotal: number | null;
  cpuTemp: number | null;
  gpuUtil: number | null;
  gpuMemMb: number | null;
  gpuTemp: number | null;
  gpuPower: number | null;
  diskUsed: number | null;
  diskTotal: number | null;
  onAc: number | null;
  bootTs: number | null;
}

const read = (p: string): string | null => {
  try {
    return readFileSync(p, "utf8");
  } catch {
    return null;
  }
};

export function parseProcStat(text: string): { cpu: CpuTimes | null; bootTs: number | null } {
  const line = text.split("\n").find((l) => l.startsWith("cpu "));
  let cpu: CpuTimes | null = null;
  if (line) {
    const v = line.trim().split(/\s+/).slice(1).map(Number);
    // user nice system idle iowait irq softirq steal (guest time is already inside user/nice)
    const total = v.slice(0, 8).reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0);
    cpu = { idle: (v[3] ?? 0) + (v[4] ?? 0), total };
  }
  const bt = /^btime\s+(\d+)/m.exec(text);
  return { cpu, bootTs: bt ? Number(bt[1]) : null };
}

/** CPU busy % between two readings, or null when there is no usable delta. */
export function cpuPercent(prev: CpuTimes | null, cur: CpuTimes | null): number | null {
  if (!prev || !cur) return null;
  const dt = cur.total - prev.total;
  if (dt <= 0) return null;
  return Math.min(100, Math.max(0, (1 - (cur.idle - prev.idle) / dt) * 100));
}

export function parseMeminfo(text: string): { used: number; total: number } | null {
  const kb = (k: string) => {
    const m = new RegExp(`^${k}:\\s+(\\d+)`, "m").exec(text);
    return m ? Number(m[1]) * 1024 : null;
  };
  const total = kb("MemTotal");
  const avail = kb("MemAvailable");
  return total !== null && avail !== null ? { used: total - avail, total } : null;
}

export function parseNvidiaSmi(text: string): Pick<HostSample, "gpuUtil" | "gpuMemMb" | "gpuTemp" | "gpuPower"> | null {
  const line = text.trim().split("\n")[0];
  if (!line) return null;
  const n = (s: string | undefined) => {
    const v = Number(s?.trim());
    return s !== undefined && s.trim() !== "" && Number.isFinite(v) ? v : null;
  };
  const [util, mem, temp, power] = line.split(",");
  if (n(util) === null) return null;
  return { gpuUtil: n(util), gpuMemMb: n(mem), gpuTemp: n(temp), gpuPower: n(power) };
}

function cpuTemp(): number | null {
  const base = "/sys/class/hwmon";
  if (!existsSync(base)) return null;
  const byName = new Map<string, string>();
  for (const d of readdirSync(base)) byName.set((read(`${base}/${d}/name`) ?? "").trim(), `${base}/${d}`);
  for (const name of ["k10temp", "coretemp", "zenpower", "acpitz"]) {
    const dir = byName.get(name);
    const v = dir ? Number(read(`${dir}/temp1_input`)) : NaN;
    if (Number.isFinite(v) && v > 0) return v / 1000;
  }
  return null;
}

/** 1 = on mains power, 0 = on battery, null = no mains supply reported (desktop / unknown). */
function onAc(): number | null {
  const base = "/sys/class/power_supply";
  if (!existsSync(base)) return null;
  for (const d of readdirSync(base)) {
    if ((read(`${base}/${d}/type`) ?? "").trim() !== "Mains") continue;
    const v = (read(`${base}/${d}/online`) ?? "").trim();
    if (v === "0" || v === "1") return Number(v);
  }
  return null;
}

function gpu(): ReturnType<typeof parseNvidiaSmi> {
  try {
    const r = Bun.spawnSync(
      ["nvidia-smi", "--query-gpu=utilization.gpu,memory.used,temperature.gpu,power.draw", "--format=csv,noheader,nounits"],
      { stdout: "pipe", stderr: "ignore", timeout: 10_000 },
    );
    return r.exitCode === 0 ? parseNvidiaSmi(r.stdout.toString()) : null;
  } catch {
    return null;
  }
}

export function disk(dir: string): { used: number; total: number; free: number } | null {
  try {
    const s = statfsSync(dir);
    const used = (s.blocks - s.bfree) * s.bsize;
    const free = s.bavail * s.bsize;
    // Same numbers as `df`: size shown to users = used + available (root-reserved blocks excluded).
    return { used, free, total: used + free };
  } catch {
    return null;
  }
}

export class HostCollector {
  private prevCpu: CpuTimes | null = null;

  constructor(private readonly dataDir: string) {}

  sample(): HostSample {
    const stat = parseProcStat(read("/proc/stat") ?? "");
    const cpu = cpuPercent(this.prevCpu, stat.cpu);
    this.prevCpu = stat.cpu;
    const mem = parseMeminfo(read("/proc/meminfo") ?? "");
    const load = Number((read("/proc/loadavg") ?? "").split(" ")[0]);
    const g = gpu();
    const d = disk(this.dataDir);
    return {
      cpu,
      load1: Number.isFinite(load) ? load : null,
      memUsed: mem?.used ?? null,
      memTotal: mem?.total ?? null,
      cpuTemp: cpuTemp(),
      gpuUtil: g?.gpuUtil ?? null,
      gpuMemMb: g?.gpuMemMb ?? null,
      gpuTemp: g?.gpuTemp ?? null,
      gpuPower: g?.gpuPower ?? null,
      diskUsed: d?.used ?? null,
      diskTotal: d?.total ?? null,
      onAc: onAc(),
      bootTs: stat.bootTs,
    };
  }
}
