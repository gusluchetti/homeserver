/** Plain-text and HTML renderings of a report. Titles and names are untrusted: HTML-escaped. */
import { addedCount, type Incident, type Report } from "./report.js";
import { C, close, esc, h2, MONO, open } from "./email.js";
import { fmtDuration, parseDay, type Day } from "./time.js";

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

function filesText(f: Report["files"]): string[] {
  if (!f?.books && !f?.share) return [];
  const out = ["", "FILES"];
  if (f.books) out.push(`  Books: ${f.books.total} in Kavita, +${f.books.added.length} this period${f.books.added.length ? `: ${f.books.added.join(", ")}` : ""}`);
  if (f.share) out.push(`  Share: ${f.share.gb} GB (${f.share.folders.map((x) => `${x.name} ${x.gb} GB`).join(", ")})`);
  return out;
}

export function renderText(r: Report): string {
  const head = [`Home server report: ${r.range.label}${r.range.partial ? " (partial)" : ""}`];
  if (r.range.coveredFrom) head.push(`Data starts ${r.range.coveredFrom}.`);
  if (!r.range.hasData) return [...head, "No data for these days: homestats wasn't running yet, or the server was off."].join("\n");
  return [...head, "", ...uptimeText(r), "", ...performanceText(r), "", ...watchingText(r), "", ...libraryText(r), ...filesText(r.files)].join("\n");
}

// ---- HTML email ---------------------------------------------------------------------------------
// Same look as the digest (src/email.ts). Phone first: a 2x2 summary grid, then label/value rows.
// Sections with nothing to say are left out rather than filled with "n/a".

const SERVICES_SHOWN = 6;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const dayMonth = (x: Day): string => `${x.d} ${MONTHS[x.m - 1]}`;

/** "30 Nov – 6 Dec 2026", "1–7 Dec 2026" or "2 Dec 2026". */
export function rangeLabel(from: string, to: string): string {
  const f = parseDay(from);
  const t = parseDay(to);
  if (from === to) return `${dayMonth(f)} ${f.y}`;
  if (f.y !== t.y) return `${dayMonth(f)} ${f.y} – ${dayMonth(t)} ${t.y}`;
  if (f.m !== t.m) return `${dayMonth(f)} – ${dayMonth(t)} ${t.y}`;
  return `${f.d}–${dayMonth(t)} ${t.y}`;
}

/** One cell of the summary grid. `value` and `sub` are plain text. */
function tile(label: string, value: string, sub: string, color: string = C.ink): string {
  return `<td width="50%" style="width:50%;padding:8px 10px;border:1px solid ${C.rule};vertical-align:top">
<div style="font-size:11px;color:${C.muted}">${esc(label)}</div>
<div style="font-size:18px;line-height:1.3;font-weight:bold;color:${color};white-space:nowrap">${esc(value)}</div>
<div style="font-size:11px;color:${C.muted}">${esc(sub) || "&nbsp;"}</div></td>`;
}

type Row = [label: string, value: string | null];

/** Label/value rows; values are plain text, null rows are skipped. A "\n" in a value starts a muted second line. */
function rows(items: Row[]): string {
  const tr = items
    .map(([k, val]) => {
      if (val === null) return "";
      const [main = "", sub] = val.split("\n");
      return `<tr><td style="padding:3px 10px 3px 0;color:${C.muted};vertical-align:top;white-space:nowrap">${esc(k)}</td><td style="padding:3px 0;text-align:right">${esc(main)}${sub ? `<div style="font-size:11px;color:${C.muted}">${esc(sub)}</div>` : ""}</td></tr>`;
    })
    .join("");
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;font:13px/1.45 ${MONO};color:${C.ink}">${tr}</table>`;
}

const join = (...xs: (string | null)[]): string | null => (xs.some((x) => x !== null) ? xs.filter((x) => x !== null).join(" · ") : null);
const para = (body: string): string => `<div style="margin:6px 0">${body}</div>`;
/** A muted line of plain-text items separated by dots. */
const note = (items: string[], size: number): string => para(`<span style="font-size:${size}px;color:${C.muted}">${items.map(esc).join(" · ")}</span>`);

function subtitle(range: Report["range"]): string {
  if (!range.hasData) return "no data";
  if (range.coveredFrom) return `data from ${range.coveredFrom}`;
  return range.partial ? "so far" : "";
}

function uptimeColor(up: number | null): string {
  if (up === null) return C.ink;
  if (up >= 99.5) return C.good;
  return up >= 95 ? C.warn : C.bad;
}

function tiles(r: Report, added: number): string {
  const p = r.previous;
  const up = r.host.uptimePct;
  const reboots = r.host.reboots ? `${r.host.reboots} reboots` : "no reboots";
  const diskSub = r.disk.weeksUntilFull ? `full in ~${r.disk.weeksUntilFull} wk` : (num(r.disk.freePct, "%") ?? "");
  const diskColor = r.disk.freePct !== null && r.disk.freePct < 15 ? C.bad : C.ink;
  return (
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;margin-top:12px;font-family:${MONO}">` +
    `<tr>${tile("uptime", num(up, "%") ?? "–", change(up, p?.uptimePct, " pt") || reboots, uptimeColor(up))}` +
    `${tile("watched", `${r.watching.hours} h`, change(r.watching.hours, p?.watchHours, " h"))}</tr>` +
    `<tr>${tile("added", String(added), change(added, p?.added, ""))}` +
    `${tile("disk free", num(r.disk.freeGb, " GB") ?? "–", diskSub, diskColor)}</tr></table>`
  );
}

/** One row each, newest last; a clean week says so in one line. */
function incidentsHtml(incidents: Incident[]): string[] {
  if (!incidents.length) return [h2("incidents"), para(`<span style="color:${C.good}">none</span>`)];
  const row = (i: Incident): Row => [
    ABOUT_SERVICE[i.kind] ? i.subject : incidentLabel(i),
    `${i.end === i.start ? incidentLabel(i) : fmtDuration(i.minutes)}${i.end === null ? ", ongoing" : ""}\n${i.start}${i.detail ? ` · ${i.detail}` : ""}`,
  ];
  return [h2("incidents"), rows(incidents.map(row))];
}

function hostHtml({ host, disk }: Report): string[] {
  const growth = disk.growthGb === null ? "" : `\n${disk.growthGb >= 0 ? "+" : "−"}${Math.abs(disk.growthGb)} GB this period`;
  return [
    h2("host"),
    rows([
      ["cpu", join(num(host.cpu.avg, "% avg"), num(host.cpu.max, "% peak"))],
      ["ram", host.mem.avgGb === null ? null : `${host.mem.avgGb} / ${num(host.mem.totalGb, " GB") ?? "?"}`],
      ["gpu", join(num(host.gpu.avg, "% avg"), num(host.gpu.powerAvgW, " W"))],
      ["temps", join(host.cpuTempMax === null ? null : `cpu ${host.cpuTempMax}°C`, host.gpu.tempMax === null ? null : `gpu ${host.gpu.tempMax}°C`)],
      ["disk", disk.usedGb === null ? null : `${disk.usedGb} / ${disk.totalGb} GB${growth}`],
    ]),
  ];
}

function servicesHtml(services: Report["services"]): string[] {
  const shown = services.filter((s, i) => i < SERVICES_SHOWN || (s.uptimePct ?? 100) < 100);
  if (!shown.length) return [];
  const row = (s: Report["services"][number]): Row => [
    s.name,
    `${s.uptimePct === null || s.uptimePct >= 100 ? "" : `${s.uptimePct}% up · `}${num(s.cpuAvg, "% cpu") ?? "–"} · ${num(s.memAvgMb, " MB") ?? "–"}`,
  ];
  const rest = services.length - shown.length;
  return [h2("services"), rows(shown.map(row)), ...(rest > 0 ? [para(`<span style="font-size:11px;color:${C.muted}">+ ${rest} more, all up</span>`)] : [])];
}

function watchingHtml(w: Report["watching"]): string[] {
  if (!w.top.length) return [];
  const m = w.methods;
  const summary = [`direct ${m.direct} h`, m.transcodeHw ? `gpu transcode ${m.transcodeHw} h` : "", m.transcodeSw ? `cpu transcode ${m.transcodeSw} h` : "", ...w.byDevice.slice(0, 3).map((d) => `${d.name} ${d.hours} h`)];
  return [h2("watching"), rows(w.top.slice(0, 6).map((t) => [t.title, `${t.hours} h`])), para(`<span style="font-size:11px;color:${C.muted}">${esc(summary.filter(Boolean).join(" · "))}</span>`)];
}

function libraryHtml(lib: Report["library"], added: number): string[] {
  if (!added && !lib.requests.length && !lib.downloadedGb && !lib.streamedGb) return [];
  const list = (items: string[]): string | null => (items.length ? items.join(", ") : null);
  return [
    h2("library"),
    rows([
      ["movies", list(lib.movies)],
      ["shows", list(lib.shows.map((s) => `${s.series} (${s.episodes})`))],
      ["albums", lib.albums.length ? String(lib.albums.length) : null],
      ["requests", list(lib.requests.map((q) => `${q.title} (${q.status})`))],
      ["traffic", `${lib.downloadedGb} GB down · ${lib.streamedGb} GB streamed`],
    ]),
    ...(lib.albums.length ? [note(lib.albums, 12)] : []),
  ];
}

function filesHtml(f: Report["files"]): string[] {
  if (!f?.books && !f?.share) return [];
  const added = f.books?.added ?? [];
  const items: Row[] = [["books", f.books ? `${f.books.total} in kavita${added.length ? `, +${added.length}` : ""}` : null]];
  if (f.share) items.push(["share", `${f.share.gb} GB`], ...f.share.folders.slice(0, 6).map((x): Row => [`  ${x.name}/`, `${x.gb} GB`]));
  return [h2("files"), rows(items), ...(added.length ? [note(added, 12)] : [])];
}

export function renderHtml(r: Report): string {
  const head = open(`home server · ${rangeLabel(r.range.from, r.range.to)}`, subtitle(r.range) || " ");
  if (!r.range.hasData) {
    return [head, para(`<span style="color:${C.muted}">homestats has no samples for these days: it wasn't running yet, or the server was off.</span>`), close()].join("\n");
  }
  const added = addedCount(r);
  return [head, tiles(r, added), ...incidentsHtml(r.incidents), ...hostHtml(r), ...servicesHtml(r.services), ...watchingHtml(r.watching), ...libraryHtml(r.library, added), ...filesHtml(r.files), close()].join("\n");
}
