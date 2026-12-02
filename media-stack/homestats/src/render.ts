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
// Built for phones first: one column, tiles that wrap (3 per row on a phone, 5 on desktop), tables of at most
// 4 columns, 14px+ text. The <style> block only trims padding on small screens; everything else is inline.

const C = { ink: "#1f2328", muted: "#656d76", line: "#d8dee4", bg: "#f6f8fa", page: "#eef1f4", good: "#1a7f37", warn: "#9a6700", bad: "#cf222e" };
const SERVICES_SHOWN = 8;
const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif";

function tile(label: string, value: string, sub: string, color = C.ink): string {
  return `<div class="tile" style="display:inline-block;vertical-align:top;width:104px;margin:0 6px 8px 0;padding:10px 12px;background:${C.bg};border-radius:8px">
<div style="font-size:11px;color:${C.muted};text-transform:uppercase;letter-spacing:.04em;white-space:nowrap">${esc(label)}</div>
<div style="font-size:21px;font-weight:600;color:${color};margin-top:2px;white-space:nowrap">${esc(value)}</div>
<div style="font-size:11px;color:${C.muted};margin-top:2px">${esc(sub) || "&nbsp;"}</div></div>`;
}

const h2 = (t: string) => `<h2 style="font-size:16px;margin:26px 0 8px;color:${C.ink};border-bottom:1px solid ${C.line};padding-bottom:6px">${esc(t)}</h2>`;

/** Simple table; columns from alignRightFrom on are right-aligned numbers. Cells may hold a second, muted line after "\n". */
function table(head: string[], rows: string[][], alignRightFrom = 1): string {
  const align = (i: number) => (i >= alignRightFrom ? "right" : "left");
  const cell = (c: string) => {
    const [main, sub] = c.split("\n");
    return esc(main) + (sub ? `<div style="font-size:12px;color:${C.muted}">${esc(sub)}</div>` : "");
  };
  const th = head.map((h, i) => `<th style="text-align:${align(i)};font-weight:600;color:${C.muted};font-size:12px;padding:4px 6px">${esc(h)}</th>`).join("");
  const tr = rows
    .map((r) => `<tr>${r.map((c, i) => `<td style="text-align:${align(i)};padding:6px;border-top:1px solid ${C.line};vertical-align:top;font-variant-numeric:tabular-nums${i >= alignRightFrom ? ";white-space:nowrap" : ""}">${cell(c)}</td>`).join("")}</tr>`)
    .join("");
  return `<table role="presentation" style="width:100%;border-collapse:collapse;font-size:14px"><tr>${th}</tr>${tr}</table>`;
}

const deltaShort = (cur: number | null, prev: number | null | undefined, unit: string): string => {
  if (cur === null || prev === null || prev === undefined) return "";
  const d = Math.round((cur - prev) * 10) / 10;
  return d === 0 ? "same as before" : `${d > 0 ? "↑" : "↓"} ${Math.abs(d)}${unit} vs before`;
};

function head(title: string): string {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light only"><meta name="supported-color-schemes" content="light only">
<title>${esc(title)}</title>
<style>
:root { color-scheme: light only; }
@media (max-width: 480px) {
  .outer { padding: 0 !important; }
  .inner { padding: 16px 14px !important; }
  .tile { width: 26% !important; margin-right: 4px !important; padding: 8px 8px !important; }
}
</style></head><body style="margin:0;padding:0;background:${C.page};-webkit-text-size-adjust:100%">`;
}

export function renderHtml(r: Report): string {
  const p = r.previous;
  const up = r.host.uptimePct;
  const upColor = up === null ? C.ink : up >= 99.5 ? C.good : up >= 95 ? C.warn : C.bad;
  const p1 = `<p style="margin:6px 0;font-size:14px;line-height:1.55">`;
  const title = `Home server: ${r.range.label}`;
  const parts: string[] = [head(title)];
  parts.push(`<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${C.page}"><tr><td align="center" class="outer" style="padding:20px 10px">`);
  parts.push(`<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff;border:1px solid ${C.line};border-radius:10px"><tr><td class="inner" style="padding:22px 24px;font-family:${FONT};color:${C.ink}">`);
  parts.push(`<h1 style="font-size:20px;margin:0">${esc(title)}</h1>`);
  const note = `${r.range.partial ? "Partial period. " : ""}${r.range.coveredFrom ? `Data starts ${r.range.coveredFrom}.` : ""}`;
  parts.push(`<div style="color:${C.muted};font-size:13px;margin:4px 0 14px">${esc(note) || "&nbsp;"}</div>`);
  parts.push(
    `<div>` +
      tile("Uptime", v(up, "%"), deltaShort(up, p?.uptimePct, " pts") || `${r.host.reboots} reboot(s)`, upColor) +
      tile("CPU avg", v(r.host.cpu.avg, "%"), `peak ${v(r.host.cpu.max, "%")}`) +
      tile("GPU avg", v(r.host.gpu.avg, "%"), `peak ${v(r.host.gpu.max, "%")}`) +
      tile("Watched", `${r.watching.hours} h`, deltaShort(r.watching.hours, p?.watchHours, " h")) +
      tile("Disk free", v(r.disk.freeGb, " GB"), r.disk.weeksUntilFull ? `full in ~${r.disk.weeksUntilFull} wk` : v(r.disk.freePct, "%")) +
      `</div>`,
  );

  parts.push(h2("Uptime and incidents"));
  parts.push(`${p1}Server offline ${esc(fmtDuration(r.host.downMinutes))}, ${r.host.reboots} reboot(s)${r.host.batteryMinutes ? `, ${esc(fmtDuration(r.host.batteryMinutes))} on battery` : ""}.</p>`);
  if (r.incidents.length) {
    parts.push(
      table(
        ["What", "Duration"],
        r.incidents.map((i) => [`${i.kind === "service_down" ? `${i.subject} down` : (INCIDENT_LABEL[i.kind] ?? i.kind)}\n${i.start} → ${i.end ?? "ongoing"}`, fmtDuration(i.minutes)]),
      ),
    );
  } else parts.push(`${p1}<span style="color:${C.good}">No incidents.</span></p>`);

  // Phones get a short table: the busiest services plus any that were down; the rest are listed by name.
  const shown = r.services.filter((s, i) => i < SERVICES_SHOWN || (s.uptimePct ?? 100) < 100);
  const rest = r.services.filter((s) => !shown.includes(s));
  parts.push(h2("Services"));
  parts.push(
    table(
      ["Service", "Uptime", "CPU avg", "RAM"],
      shown.map((s) => [`${s.name}\nCPU peak ${v(s.cpuMax, "%")}`, v(s.uptimePct, "%"), v(s.cpuAvg, "%"), v(s.memAvgMb, " MB")]),
    ),
  );
  if (rest.length) parts.push(`${p1}<span style="color:${C.muted}">Also running, 100% uptime: ${rest.map((s) => esc(s.name)).join(", ")}.</span></p>`);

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
  if (r.library.requests.length) parts.push(table(["Request", "Status"], r.library.requests.map((q) => [`${q.title}\n${q.kind}, ${q.at}`, q.status])));

  parts.push(`<p style="color:${C.muted};font-size:12px;margin:26px 0 0">Sent by homestats. Ask Claude "how was the server on &lt;day&gt;?" for any other period.</p>`);
  parts.push(`</td></tr></table></td></tr></table></body></html>`);
  return parts.join("\n");
}
