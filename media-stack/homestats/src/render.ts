/** Plain-text and HTML renderings of a report. Titles and names are untrusted: HTML-escaped. */
import type { Report } from "./report.js";
import { C, close, esc, h2, MONO, open } from "./email.js";
import { fmtDuration } from "./time.js";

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
  const f = r.files;
  if (f?.books || f?.share) {
    L.push("");
    L.push("FILES");
    if (f.books) L.push(`  Books: ${f.books.total} in Kavita, +${f.books.added.length} this period${f.books.added.length ? `: ${f.books.added.join(", ")}` : ""}`);
    if (f.share) L.push(`  Share: ${f.share.gb} GB (${f.share.folders.map((x) => `${x.name} ${x.gb} GB`).join(", ")})`);
  }
  return L.join("\n");
}

// ---- HTML email ---------------------------------------------------------------------------------
// Same look as the digest (src/email.ts): light, monospace, semibold blue links. Phone first: stat boxes
// wrap (3 per row on a phone), tables have at most 4 columns.

const SERVICES_SHOWN = 8;

function stat(label: string, value: string, sub: string, color: string = C.ink): string {
  return `<div style="display:inline-block;vertical-align:top;width:94px;margin:0 4px 6px 0;padding:5px 7px;border:1px solid ${C.rule}">
<div style="font-size:11px;color:${C.muted}">${esc(label)}</div>
<div style="font-size:15px;font-weight:bold;color:${color};white-space:nowrap">${esc(value)}</div>
<div style="font-size:11px;color:${C.muted}">${esc(sub) || "&nbsp;"}</div></div>`;
}

/** Columns from alignRightFrom on are right-aligned numbers. A cell's text after "\n" goes on a second, muted line. */
function table(head: string[], rows: string[][], alignRightFrom = 1): string {
  const align = (i: number) => (i >= alignRightFrom ? "right" : "left");
  const cell = (c: string) => {
    const [main, sub] = c.split("\n");
    return esc(main) + (sub ? `<div style="font-size:11px;color:${C.muted}">${esc(sub)}</div>` : "");
  };
  const th = head.map((h, i) => `<th style="text-align:${align(i)};font-weight:normal;color:${C.muted};font-size:11px;padding:3px 3px">${esc(h)}</th>`).join("");
  const tr = rows
    .map((r) => `<tr>${r.map((c, i) => `<td style="text-align:${align(i)};padding:4px 3px;border-top:1px solid ${C.rule};vertical-align:top${i >= alignRightFrom ? ";white-space:nowrap" : ""}">${cell(c)}</td>`).join("")}</tr>`)
    .join("");
  return `<table role="presentation" style="width:100%;border-collapse:collapse;font:12px/1.45 ${MONO};color:${C.ink}"><tr>${th}</tr>${tr}</table>`;
}

const deltaShort = (cur: number | null, prev: number | null | undefined, unit: string): string => {
  if (cur === null || prev === null || prev === undefined) return "";
  const d = Math.round((cur - prev) * 10) / 10;
  return d === 0 ? "=" : `${d > 0 ? "↑" : "↓"}${Math.abs(d)}${unit}`;
};

export function renderHtml(r: Report): string {
  const p = r.previous;
  const up = r.host.uptimePct;
  const upColor = up === null ? C.ink : up >= 99.5 ? C.good : up >= 95 ? C.warn : C.bad;
  const para = (body: string) => `<div style="margin:4px 0">${body}</div>`;
  const sub = [r.range.partial ? "partial" : "", r.range.coveredFrom ? `data from ${r.range.coveredFrom}` : ""].filter(Boolean).join(" · ");
  const parts: string[] = [open(`home server · ${r.range.label}`, sub || " ")];

  parts.push(
    `<div style="margin-top:10px">` +
      stat("uptime", v(up, "%"), deltaShort(up, p?.uptimePct, "pt") || `${r.host.reboots} reboots`, upColor) +
      stat("cpu", v(r.host.cpu.avg, "%"), `peak ${v(r.host.cpu.max, "%")}`) +
      stat("gpu", v(r.host.gpu.avg, "%"), `peak ${v(r.host.gpu.max, "%")}`) +
      stat("watched", `${r.watching.hours} h`, deltaShort(r.watching.hours, p?.watchHours, " h")) +
      stat("disk free", v(r.disk.freeGb, " GB"), r.disk.weeksUntilFull ? `full ~${r.disk.weeksUntilFull} wk` : v(r.disk.freePct, "%")) +
      `</div>`,
  );

  parts.push(h2("incidents"));
  if (r.incidents.length) {
    parts.push(
      table(
        ["what", "time"],
        r.incidents.map((i) => [`${i.kind === "service_down" ? `${i.subject} down` : (INCIDENT_LABEL[i.kind] ?? i.kind)}\n${i.start} → ${i.end ?? "ongoing"}`, fmtDuration(i.minutes)]),
      ),
    );
  } else parts.push(para(`<span style="color:${C.good}">none</span>`));

  const shown = r.services.filter((s, i) => i < SERVICES_SHOWN || (s.uptimePct ?? 100) < 100);
  const rest = r.services.filter((s) => !shown.includes(s));
  parts.push(h2("services"));
  parts.push(
    table(
      ["service", "up", "cpu", "ram"],
      shown.map((s) => [`${s.name}\npeak ${v(s.cpuMax, "%")}`, v(s.uptimePct, "%"), v(s.cpuAvg, "%"), v(s.memAvgMb, " MB")]),
    ),
  );
  if (rest.length) parts.push(para(`<span style="color:${C.muted}">+ ${rest.map((s) => esc(s.name)).join(", ")}</span>`));

  parts.push(h2("host"));
  parts.push(
    para(
      `cpu ${v(r.host.cpu.avg, "%")} avg, ${v(r.host.cpu.max, "%")} peak, load ${v(r.host.load.avg)}<br>` +
        `ram ${v(r.host.mem.avgGb)}/${v(r.host.mem.totalGb)} GB, peak ${v(r.host.mem.maxGb)} GB<br>` +
        `gpu ${v(r.host.gpu.avg, "%")} avg, ${v(r.host.gpu.max, "%")} peak, ${v(r.host.gpu.powerAvgW, " W")}<br>` +
        `temp cpu ${v(r.host.cpuTempMax, "°C")}, gpu ${v(r.host.gpu.tempMax, "°C")}<br>` +
        `disk ${v(r.disk.usedGb)}/${v(r.disk.totalGb, " GB")}${r.disk.growthGb === null ? "" : `, ${r.disk.growthGb >= 0 ? "+" : ""}${r.disk.growthGb} GB`}<br>` +
        `<span style="color:${C.muted}">busiest hour ${esc(r.host.cpu.busiestHour ?? "n/a")}</span>`,
    ),
  );

  parts.push(h2("watching"));
  parts.push(para(`${r.watching.hours} h · direct ${r.watching.methods.direct} h · gpu ${r.watching.methods.transcodeHw} h · cpu ${r.watching.methods.transcodeSw} h`));
  if (r.watching.top.length) parts.push(table(["title", "items", "h"], r.watching.top.map((t) => [t.title, String(t.items), String(t.hours)])));
  if (r.watching.byDevice.length) parts.push(para(`<span style="color:${C.muted}">${r.watching.byDevice.map((d) => `${esc(d.name)} ${d.hours} h`).join(" · ")}</span>`));
  if (r.watching.byUser.length > 1) parts.push(para(`<span style="color:${C.muted}">${r.watching.byUser.map((d) => `${esc(d.name)} ${d.hours} h`).join(" · ")}</span>`));

  parts.push(h2("library"));
  parts.push(para(`+${addedCount(r)} items · ${r.library.downloadedGb} GB down · ${r.library.streamedGb} GB streamed`));
  const list = (label: string, items: string[]) => items.length && parts.push(para(`<span style="color:${C.muted}">${label}</span> ${items.map(esc).join(", ")}`));
  list("movies", r.library.movies);
  list("shows", r.library.shows.map((s) => `${s.series} (${s.episodes})`));
  list("albums", r.library.albums);
  if (r.library.requests.length) parts.push(table(["request", "status"], r.library.requests.map((q) => [`${q.title}\n${q.kind}, ${q.at}`, q.status])));

  const f = r.files;
  if (f?.books) {
    parts.push(h2("books"));
    parts.push(para(`+${f.books.added.length} this period · ${f.books.total} in kavita`));
    list("added", f.books.added);
  }
  if (f?.share) {
    parts.push(h2("file share"));
    parts.push(para(`${f.share.gb} GB used`));
    if (f.share.folders.length) parts.push(table(["folder", "GB"], f.share.folders.slice(0, 8).map((x) => [x.name, String(x.gb)])));
  }

  parts.push(close());
  return parts.join("\n");
}
