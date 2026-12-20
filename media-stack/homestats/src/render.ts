/** Plain-text rendering of a report, for the stats API. */
import { addedCount, type Incident, type Report } from "./report.js";
import { fmtDuration } from "./time.js";

type Num = number | null | undefined;

const num = (n: Num, unit = ""): string | null => (n === null || n === undefined ? null : `${n}${unit}`);
const v = (n: Num, unit = ""): string => num(n, unit) ?? "n/a";

/** "↑ 2 h vs before", "same as before", or "" when either side is unknown. */
function change(cur: number | null, prev: Num, unit: string, than = "before"): string {
  if (cur === null || prev === null || prev === undefined) return "";
  const d = Math.round((cur - prev) * 10) / 10;
  return d === 0 ? "same as before" : `${d > 0 ? "↑" : "↓"} ${Math.abs(d)}${unit} vs ${than}`;
}

const delta = (cur: number | null, prev: Num, unit: string): string => {
  const c = change(cur, prev, unit, "previous");
  return c && ` (${c})`;
};

const INCIDENT_LABEL: Record<string, string> = {
  host_down: "Server offline",
  service_down: "Service down",
  disk_low: "Disk almost full",
  mem_low: "Memory almost full",
  oom_kill: "out of memory",
  restart: "crashed, restarted",
  on_battery: "On battery",
};
const incidentLabel = (i: Incident): string => INCIDENT_LABEL[i.kind] ?? i.kind;
/** Incidents about one service; the others are about the machine. */
const ABOUT_SERVICE: Record<string, string> = { service_down: "down", oom_kill: "out of memory", restart: "crashed, restarted" };

function incidentLine(i: Incident): string {
  const about = ABOUT_SERVICE[i.kind];
  const what = about ? `${i.subject} ${about}` : incidentLabel(i);
  // A kill or a crash happens at one moment.
  const when = i.end === i.start ? i.start : `${i.start} → ${i.end ?? "ongoing"} (${fmtDuration(i.minutes)})`;
  return `${what}: ${when}${i.detail ? `, ${i.detail}` : ""}`;
}

/** "  Label: a, b" as one line, or nothing for an empty list. */
const listLine = (label: string, items: string[]): string[] => (items.length ? [`  ${label}: ${items.join(", ")}`] : []);

function uptimeText(r: Report): string[] {
  const { host } = r;
  const battery = host.batteryMinutes ? `, ${fmtDuration(host.batteryMinutes)} on battery` : "";
  const bad = r.services.filter((s) => (s.uptimePct ?? 100) < 100);
  return [
    "UPTIME",
    `  Server: ${v(host.uptimePct, "%")}${delta(host.uptimePct, r.previous?.uptimePct, " pts")}, offline ${fmtDuration(host.downMinutes)}, ${host.reboots} reboot(s)${battery}`,
    bad.length ? `  Services below 100%: ${bad.map((s) => `${s.name} ${s.uptimePct}%`).join(", ")}` : "  All services 100% while the server was on.",
    ...r.incidents.map((i) => `  - ${incidentLine(i)}`),
  ];
}

function performanceText({ host, disk, services, previous }: Report): string[] {
  const growth = disk.growthGb === null ? "growth n/a" : `${disk.growthGb >= 0 ? "+" : ""}${disk.growthGb} GB this period`;
  const full = disk.weeksUntilFull ? `, full in ~${disk.weeksUntilFull} weeks at this rate` : "";
  return [
    "PERFORMANCE",
    `  CPU: avg ${v(host.cpu.avg, "%")}${delta(host.cpu.avg, previous?.cpuAvg, " pts")}, peak ${v(host.cpu.max, "%")}, busiest hour ${host.cpu.busiestHour ?? "n/a"}, load avg ${v(host.load.avg)}`,
    `  RAM: avg ${v(host.mem.avgGb)} GB, peak ${v(host.mem.maxGb)} GB of ${v(host.mem.totalGb)} GB`,
    `  GPU: avg ${v(host.gpu.avg, "%")}, peak ${v(host.gpu.max, "%")}, VRAM peak ${v(host.gpu.memMaxMb, " MB")}, avg power ${v(host.gpu.powerAvgW, " W")}`,
    `  Temps: CPU peak ${v(host.cpuTempMax, " °C")}, GPU peak ${v(host.gpu.tempMax, " °C")}`,
    `  Disk: ${v(disk.freeGb, " GB")} free (${v(disk.freePct, "%")}), ${growth}${full}`,
    "  Top services by CPU / RAM:",
    ...services.slice(0, 6).map((s) => `    ${s.name}: CPU avg ${v(s.cpuAvg, "%")} (peak ${v(s.cpuMax, "%")}), RAM avg ${v(s.memAvgMb, " MB")}`),
  ];
}

function watchingText({ watching: w, previous }: Report): string[] {
  return [
    "WATCHING",
    `  ${w.hours} h watched${delta(w.hours, previous?.watchHours, " h")}; direct play ${w.methods.direct} h, GPU transcode ${w.methods.transcodeHw} h, CPU transcode ${w.methods.transcodeSw} h`,
    ...listLine("Top", w.top.map((t) => `${t.title} (${t.hours} h)`)),
    ...listLine("Users", w.byUser.map((u) => `${u.name} ${u.hours} h`)),
    ...listLine("Devices", w.byDevice.map((u) => `${u.name} ${u.hours} h`)),
  ];
}

function libraryText(r: Report): string[] {
  const lib = r.library;
  const added = addedCount(r);
  return [
    "LIBRARY",
    `  Added: ${added} item(s)${delta(added, r.previous?.added, "")}. Downloaded ${lib.downloadedGb} GB${delta(lib.downloadedGb, r.previous?.downloadedGb, " GB")}, streamed ${lib.streamedGb} GB.`,
    ...listLine("Movies", lib.movies),
    ...listLine("Shows", lib.shows.map((s) => `${s.series} (${s.episodes} ep)`)),
    ...listLine("Albums", lib.albums),
    ...listLine("Requests", lib.requests.map((q) => `${q.title} [${q.status}]`)),
  ];
}

export function renderText(r: Report): string {
  const head = [`Home server report: ${r.range.label}${r.range.partial ? " (partial)" : ""}`];
  if (r.range.coveredFrom) head.push(`Data starts ${r.range.coveredFrom}.`);
  if (!r.range.hasData) return [...head, "No data for these days: homestats wasn't running yet, or the server was off."].join("\n");
  return [...head, "", ...uptimeText(r), "", ...performanceText(r), "", ...watchingText(r), "", ...libraryText(r)].join("\n");
}
