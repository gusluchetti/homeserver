/** Plain-text and HTML renderings of a report. Titles and names are untrusted: HTML-escaped. */
import type { Report } from "./report.js";
import { fmtDuration } from "./time.js";

const esc = (s: unknown): string =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const v = (n: number | null | undefined, unit = ""): string => (n === null || n === undefined ? "n/a" : `${n}${unit}`);

function delta(cur: number | null, prev: number | null | undefined, unit: string): string {
  if (cur === null || prev === null || prev === undefined) return "";
  const d = Math.round((cur - prev) * 10) / 10;
  if (d === 0) return " (same as before)";
  const arrow = d > 0 ? "↑" : "↓";
  return ` (${arrow} ${Math.abs(d)}${unit} vs previous)`;
}

const INCIDENT_LABEL: Record<string, string> = {
  host_down: "Server offline",
  service_down: "Service down",
  disk_low: "Disk almost full",
  on_battery: "On battery",
};

function incidentLine(i: Report["incidents"][number]): string {
  const what = i.kind === "service_down" ? `${i.subject} down` : (INCIDENT_LABEL[i.kind] ?? i.kind);
  return `${what}: ${i.start} → ${i.end ?? "ongoing"} (${fmtDuration(i.minutes)})${i.detail ? `, ${i.detail}` : ""}`;
}

function addedCount(r: Report): number {
  return r.library.movies.length + r.library.shows.reduce((a, s) => a + s.episodes, 0) + r.library.albums.length;
}

export function renderText(r: Report): string {
  const p = r.previous;
  const L: string[] = [];
  L.push(`Home server report: ${r.range.label}${r.range.partial ? " (partial)" : ""}`);
  if (r.range.coveredFrom) L.push(`Data starts ${r.range.coveredFrom}.`);
  L.push("");
  L.push("UPTIME");
  L.push(`  Server: ${v(r.host.uptimePct, "%")}${delta(r.host.uptimePct, p?.uptimePct, " pts")}, offline ${fmtDuration(r.host.downMinutes)}, ${r.host.reboots} reboot(s)${r.host.batteryMinutes ? `, ${fmtDuration(r.host.batteryMinutes)} on battery` : ""}`);
  const bad = r.services.filter((s) => (s.uptimePct ?? 100) < 100);
  L.push(bad.length ? `  Services below 100%: ${bad.map((s) => `${s.name} ${s.uptimePct}%`).join(", ")}` : "  All services 100% while the server was on.");
  if (r.incidents.length) for (const i of r.incidents) L.push(`  - ${incidentLine(i)}`);
  L.push("");
  L.push("PERFORMANCE");
  L.push(`  CPU: avg ${v(r.host.cpu.avg, "%")}${delta(r.host.cpu.avg, p?.cpuAvg, " pts")}, peak ${v(r.host.cpu.max, "%")}, busiest hour ${r.host.cpu.busiestHour ?? "n/a"}, load avg ${v(r.host.load.avg)}`);
  L.push(`  RAM: avg ${v(r.host.mem.avgGb)} GB, peak ${v(r.host.mem.maxGb)} GB of ${v(r.host.mem.totalGb)} GB`);
  L.push(`  GPU: avg ${v(r.host.gpu.avg, "%")}, peak ${v(r.host.gpu.max, "%")}, VRAM peak ${v(r.host.gpu.memMaxMb, " MB")}, avg power ${v(r.host.gpu.powerAvgW, " W")}`);
  L.push(`  Temps: CPU peak ${v(r.host.cpuTempMax, " °C")}, GPU peak ${v(r.host.gpu.tempMax, " °C")}`);
  L.push(`  Disk: ${v(r.disk.freeGb, " GB")} free (${v(r.disk.freePct, "%")}), ${r.disk.growthGb === null ? "growth n/a" : `${r.disk.growthGb >= 0 ? "+" : ""}${r.disk.growthGb} GB this period`}${r.disk.weeksUntilFull ? `, full in ~${r.disk.weeksUntilFull} weeks at this rate` : ""}`);
  L.push("  Top services by CPU / RAM:");
  for (const s of r.services.slice(0, 6)) L.push(`    ${s.name}: CPU avg ${v(s.cpuAvg, "%")} (peak ${v(s.cpuMax, "%")}), RAM avg ${v(s.memAvgMb, " MB")}`);
  L.push("");
  L.push("WATCHING");
  L.push(`  ${r.watching.hours} h watched${delta(r.watching.hours, p?.watchHours, " h")}; direct play ${r.watching.methods.direct} h, GPU transcode ${r.watching.methods.transcodeHw} h, CPU transcode ${r.watching.methods.transcodeSw} h`);
  if (r.watching.top.length) L.push(`  Top: ${r.watching.top.map((t) => `${t.title} (${t.hours} h)`).join(", ")}`);
  if (r.watching.byUser.length) L.push(`  Users: ${r.watching.byUser.map((u) => `${u.name} ${u.hours} h`).join(", ")}`);
  if (r.watching.byDevice.length) L.push(`  Devices: ${r.watching.byDevice.map((u) => `${u.name} ${u.hours} h`).join(", ")}`);
  L.push("");
  L.push("LIBRARY");
  L.push(`  Added: ${addedCount(r)} item(s)${delta(addedCount(r), p?.added, "")}. Downloaded ${r.library.downloadedGb} GB${delta(r.library.downloadedGb, p?.downloadedGb, " GB")}, streamed ${r.library.streamedGb} GB.`);
  if (r.library.movies.length) L.push(`  Movies: ${r.library.movies.join(", ")}`);
  if (r.library.shows.length) L.push(`  Shows: ${r.library.shows.map((s) => `${s.series} (${s.episodes} ep)`).join(", ")}`);
  if (r.library.albums.length) L.push(`  Albums: ${r.library.albums.join(", ")}`);
  if (r.library.requests.length) L.push(`  Requests: ${r.library.requests.map((q) => `${q.title} [${q.status}]`).join(", ")}`);
  return L.join("\n");
}

// ---- HTML email ---------------------------------------------------------------------------------

const C = { ink: "#1f2328", muted: "#656d76", line: "#d8dee4", bg: "#f6f8fa", good: "#1a7f37", warn: "#9a6700", bad: "#cf222e", accent: "#0969da" };

function tile(label: string, value: string, sub: string, color = C.ink): string {
  return `<td style="padding:12px 14px;background:${C.bg};border-radius:8px;vertical-align:top;width:20%">
<div style="font-size:12px;color:${C.muted};text-transform:uppercase;letter-spacing:.04em">${esc(label)}</div>
<div style="font-size:22px;font-weight:600;color:${color};margin-top:2px">${esc(value)}</div>
<div style="font-size:12px;color:${C.muted};margin-top:2px">${esc(sub)}</div></td>`;
}

const h2 = (t: string) => `<h2 style="font-size:15px;margin:28px 0 8px;color:${C.ink};border-bottom:1px solid ${C.line};padding-bottom:6px">${esc(t)}</h2>`;

function table(head: string[], rows: string[][], alignRightFrom = 1): string {
  const th = head.map((h, i) => `<th style="text-align:${i >= alignRightFrom ? "right" : "left"};font-weight:600;color:${C.muted};font-size:12px;padding:4px 8px">${esc(h)}</th>`).join("");
  const tr = rows
    .map((r) => `<tr>${r.map((c, i) => `<td style="text-align:${i >= alignRightFrom ? "right" : "left"};padding:4px 8px;border-top:1px solid ${C.line};font-variant-numeric:tabular-nums">${esc(c)}</td>`).join("")}</tr>`)
    .join("");
  return `<table style="width:100%;border-collapse:collapse;font-size:13px"><tr>${th}</tr>${tr}</table>`;
}

const deltaShort = (cur: number | null, prev: number | null | undefined, unit: string): string => {
  if (cur === null || prev === null || prev === undefined) return "";
  const d = Math.round((cur - prev) * 10) / 10;
  return d === 0 ? "same as previous" : `${d > 0 ? "↑" : "↓"} ${Math.abs(d)}${unit} vs previous`;
};

export function renderHtml(r: Report): string {
  const p = r.previous;
  const up = r.host.uptimePct;
  const upColor = up === null ? C.ink : up >= 99.5 ? C.good : up >= 95 ? C.warn : C.bad;
  const p1 = `<p style="margin:6px 0;font-size:13px;line-height:1.5">`;
  const parts: string[] = [];
  parts.push(`<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;color:${C.ink};max-width:680px;margin:0 auto;padding:20px">`);
  parts.push(`<h1 style="font-size:20px;margin:0">Home server: ${esc(r.range.label)}</h1>`);
  parts.push(`<div style="color:${C.muted};font-size:13px;margin:4px 0 16px">${r.range.partial ? "Partial period. " : ""}${r.range.coveredFrom ? `Data starts ${esc(r.range.coveredFrom)}.` : ""}</div>`);
  parts.push(`<table style="width:100%;border-collapse:separate;border-spacing:6px"><tr>
${tile("Uptime", v(up, "%"), deltaShort(up, p?.uptimePct, " pts") || `${r.host.reboots} reboot(s)`, upColor)}
${tile("CPU avg", v(r.host.cpu.avg, "%"), `peak ${v(r.host.cpu.max, "%")}`)}
${tile("GPU avg", v(r.host.gpu.avg, "%"), `peak ${v(r.host.gpu.max, "%")}`)}
${tile("Watched", `${r.watching.hours} h`, deltaShort(r.watching.hours, p?.watchHours, " h"))}
${tile("Disk free", v(r.disk.freeGb, " GB"), r.disk.weeksUntilFull ? `full in ~${r.disk.weeksUntilFull} wk` : v(r.disk.freePct, "%"))}
</tr></table>`);

  parts.push(h2("Uptime and incidents"));
  parts.push(`${p1}Server offline ${esc(fmtDuration(r.host.downMinutes))}, ${r.host.reboots} reboot(s)${r.host.batteryMinutes ? `, ${esc(fmtDuration(r.host.batteryMinutes))} on battery` : ""}.</p>`);
  if (r.incidents.length) {
    parts.push(table(["What", "From", "To", "Duration"], r.incidents.map((i) => [i.kind === "service_down" ? `${i.subject} down` : (INCIDENT_LABEL[i.kind] ?? i.kind), i.start, i.end ?? "ongoing", fmtDuration(i.minutes)]), 3));
  } else parts.push(`${p1}<span style="color:${C.good}">No incidents.</span></p>`);

  parts.push(h2("Services"));
  parts.push(
    table(
      ["Service", "Uptime", "CPU avg", "CPU peak", "RAM avg", "Net in", "Net out"],
      r.services.map((s) => [s.name, v(s.uptimePct, "%"), v(s.cpuAvg, "%"), v(s.cpuMax, "%"), v(s.memAvgMb, " MB"), `${s.rxGb} GB`, `${s.txGb} GB`]),
    ),
  );

  parts.push(h2("Performance"));
  parts.push(`${p1}<b>CPU</b> avg ${v(r.host.cpu.avg, "%")}, peak ${v(r.host.cpu.max, "%")}, load ${v(r.host.load.avg)}; busiest hour ${esc(r.host.cpu.busiestHour ?? "n/a")}.<br>
<b>RAM</b> avg ${v(r.host.mem.avgGb)} GB, peak ${v(r.host.mem.maxGb)} GB of ${v(r.host.mem.totalGb)} GB.<br>
<b>GPU</b> avg ${v(r.host.gpu.avg, "%")}, peak ${v(r.host.gpu.max, "%")}, VRAM peak ${v(r.host.gpu.memMaxMb, " MB")}, avg ${v(r.host.gpu.powerAvgW, " W")}.<br>
<b>Temperatures</b> CPU peak ${v(r.host.cpuTempMax, " °C")}, GPU peak ${v(r.host.gpu.tempMax, " °C")}.<br>
<b>Disk</b> ${v(r.disk.usedGb, " GB")} used of ${v(r.disk.totalGb, " GB")}, ${r.disk.growthGb === null ? "growth n/a" : `${r.disk.growthGb >= 0 ? "+" : ""}${r.disk.growthGb} GB this period`}.</p>`);

  parts.push(h2("Watching"));
  parts.push(`${p1}${r.watching.hours} h watched. Direct play ${r.watching.methods.direct} h, GPU transcode ${r.watching.methods.transcodeHw} h, CPU transcode ${r.watching.methods.transcodeSw} h.</p>`);
  if (r.watching.top.length) parts.push(table(["Title", "Items", "Hours"], r.watching.top.map((t) => [t.title, String(t.items), String(t.hours)])));
  if (r.watching.byDevice.length) parts.push(`${p1}<b>Devices</b>: ${r.watching.byDevice.map((d) => `${esc(d.name)} ${d.hours} h`).join(", ")}</p>`);
  if (r.watching.byUser.length > 1) parts.push(`${p1}<b>Users</b>: ${r.watching.byUser.map((d) => `${esc(d.name)} ${d.hours} h`).join(", ")}</p>`);

  parts.push(h2("Library"));
  parts.push(`${p1}${addedCount(r)} item(s) added${p ? ` (${esc(deltaShort(addedCount(r), p.added, ""))})` : ""}. Downloaded ${r.library.downloadedGb} GB, streamed ${r.library.streamedGb} GB.</p>`);
  if (r.library.movies.length) parts.push(`${p1}<b>Movies</b>: ${r.library.movies.map(esc).join(", ")}</p>`);
  if (r.library.shows.length) parts.push(`${p1}<b>Shows</b>: ${r.library.shows.map((s) => `${esc(s.series)} (${s.episodes} ep)`).join(", ")}</p>`);
  if (r.library.albums.length) parts.push(`${p1}<b>Albums</b>: ${r.library.albums.map(esc).join(", ")}</p>`);
  if (r.library.requests.length) parts.push(table(["Request", "Type", "Status", "When"], r.library.requests.map((q) => [q.title, q.kind, q.status, q.at]), 9));

  parts.push(`<p style="color:${C.muted};font-size:12px;margin-top:28px">Sent by homestats. Ask Claude "how was the server on &lt;day&gt;?" for any other period.</p></div>`);
  return parts.join("\n");
}
