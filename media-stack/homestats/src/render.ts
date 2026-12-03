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
  if (!r.range.hasData) {
    L.push("No data for these days: homestats wasn't running yet, or the server was off.");
    return L.join("\n");
  }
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
// Same look as the digest (src/email.ts). Phone first: a 2x2 summary grid, then label/value rows.
// Sections with nothing to say are left out rather than filled with "n/a".

const SERVICES_SHOWN = 6;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "30 Nov – 6 Dec 2026", "1–7 Dec 2026" or "2 Dec 2026". */
export function rangeLabel(from: string, to: string): string {
  const [fy, fm, fd] = from.split("-").map(Number) as [number, number, number];
  const [ty, tm, td] = to.split("-").map(Number) as [number, number, number];
  if (from === to) return `${fd} ${MONTHS[fm - 1]} ${fy}`;
  if (fy !== ty) return `${fd} ${MONTHS[fm - 1]} ${fy} – ${td} ${MONTHS[tm - 1]} ${ty}`;
  if (fm !== tm) return `${fd} ${MONTHS[fm - 1]} – ${td} ${MONTHS[tm - 1]} ${ty}`;
  return `${fd}–${td} ${MONTHS[tm - 1]} ${ty}`;
}

/** One cell of the summary grid. `value` and `sub` are plain text. */
function tile(label: string, value: string, sub: string, color: string = C.ink): string {
  return `<td width="50%" style="width:50%;padding:8px 10px;border:1px solid ${C.rule};vertical-align:top">
<div style="font-size:11px;color:${C.muted}">${esc(label)}</div>
<div style="font-size:18px;line-height:1.3;font-weight:bold;color:${color};white-space:nowrap">${esc(value)}</div>
<div style="font-size:11px;color:${C.muted}">${esc(sub) || "&nbsp;"}</div></td>`;
}

/** Label/value rows; values are plain text, null rows are skipped. A "\n" in a value starts a muted second line. */
function rows(items: [string, string | null][]): string {
  const tr = items
    .filter((x): x is [string, string] => x[1] !== null)
    .map(([k, val]) => {
      const [main, sub] = val.split("\n");
      return `<tr><td style="padding:3px 10px 3px 0;color:${C.muted};vertical-align:top;white-space:nowrap">${esc(k)}</td><td style="padding:3px 0;text-align:right">${esc(main)}${sub ? `<div style="font-size:11px;color:${C.muted}">${esc(sub)}</div>` : ""}</td></tr>`;
    })
    .join("");
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;font:13px/1.45 ${MONO};color:${C.ink}">${tr}</table>`;
}

const num = (n: number | null | undefined, unit = ""): string | null => (n === null || n === undefined ? null : `${n}${unit}`);
const join = (...xs: (string | null)[]): string | null => (xs.some((x) => x !== null) ? xs.filter((x) => x !== null).join(" · ") : null);

const deltaShort = (cur: number | null, prev: number | null | undefined, unit: string): string => {
  if (cur === null || prev === null || prev === undefined) return "";
  const d = Math.round((cur - prev) * 10) / 10;
  return d === 0 ? "same as before" : `${d > 0 ? "↑" : "↓"} ${Math.abs(d)}${unit} vs before`;
};

export function renderHtml(r: Report): string {
  const p = r.previous;
  const label = rangeLabel(r.range.from, r.range.to);
  const subtitle = !r.range.hasData ? "no data" : r.range.coveredFrom ? `data from ${r.range.coveredFrom}` : r.range.partial ? "so far" : "";
  const parts: string[] = [open(`home server · ${label}`, subtitle || " ")];
  const para = (body: string) => `<div style="margin:6px 0">${body}</div>`;

  if (!r.range.hasData) {
    parts.push(para(`<span style="color:${C.muted}">homestats has no samples for these days: it wasn't running yet, or the server was off.</span>`), close());
    return parts.join("\n");
  }

  const up = r.host.uptimePct;
  const upColor = up === null ? C.ink : up >= 99.5 ? C.good : up >= 95 ? C.warn : C.bad;
  const added = addedCount(r);
  const diskColor = r.disk.freePct !== null && r.disk.freePct < 15 ? C.bad : C.ink;
  parts.push(
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;margin-top:12px;font-family:${MONO}">` +
      `<tr>${tile("uptime", num(up, "%") ?? "–", deltaShort(up, p?.uptimePct, " pt") || (r.host.reboots ? `${r.host.reboots} reboots` : "no reboots"), upColor)}` +
      `${tile("watched", `${r.watching.hours} h`, deltaShort(r.watching.hours, p?.watchHours, " h"))}</tr>` +
      `<tr>${tile("added", String(added), deltaShort(added, p?.added, ""))}` +
      `${tile("disk free", num(r.disk.freeGb, " GB") ?? "–", r.disk.weeksUntilFull ? `full in ~${r.disk.weeksUntilFull} wk` : (num(r.disk.freePct, "%") ?? ""), diskColor)}</tr></table>`,
  );

  // Incidents: one row each, newest last; a clean week says so in one line.
  parts.push(h2("incidents"));
  if (r.incidents.length) {
    parts.push(
      rows(
        r.incidents.map((i) => [
          i.kind === "service_down" ? i.subject : (INCIDENT_LABEL[i.kind] ?? i.kind),
          `${fmtDuration(i.minutes)}${i.end === null ? ", ongoing" : ""}\n${i.start}${i.detail ? ` · ${i.detail}` : ""}`,
        ]),
      ),
    );
  } else parts.push(para(`<span style="color:${C.good}">none</span>`));

  parts.push(h2("host"));
  parts.push(
    rows([
      ["cpu", join(num(r.host.cpu.avg, "% avg"), num(r.host.cpu.max, "% peak"))],
      ["ram", r.host.mem.avgGb === null ? null : `${r.host.mem.avgGb} / ${num(r.host.mem.totalGb, " GB") ?? "?"}`],
      ["gpu", join(num(r.host.gpu.avg, "% avg"), num(r.host.gpu.powerAvgW, " W"))],
      ["temps", join(r.host.cpuTempMax === null ? null : `cpu ${r.host.cpuTempMax}°C`, r.host.gpu.tempMax === null ? null : `gpu ${r.host.gpu.tempMax}°C`)],
      ["disk", r.disk.usedGb === null ? null : `${r.disk.usedGb} / ${r.disk.totalGb} GB${r.disk.growthGb === null ? "" : `\n${r.disk.growthGb >= 0 ? "+" : "−"}${Math.abs(r.disk.growthGb)} GB this period`}`],
    ]),
  );

  const shown = r.services.filter((s, i) => i < SERVICES_SHOWN || (s.uptimePct ?? 100) < 100);
  if (shown.length) {
    parts.push(h2("services"));
    parts.push(
      rows(
        shown.map((s) => [
          s.name,
          `${s.uptimePct === null || s.uptimePct >= 100 ? "" : `${s.uptimePct}% up · `}${num(s.cpuAvg, "% cpu") ?? "–"} · ${num(s.memAvgMb, " MB") ?? "–"}`,
        ]),
      ),
    );
    const rest = r.services.length - shown.length;
    if (rest > 0) parts.push(para(`<span style="font-size:11px;color:${C.muted}">+ ${rest} more, all up</span>`));
  }

  if (r.watching.top.length) {
    parts.push(h2("watching"));
    const m = r.watching.methods;
    parts.push(rows(r.watching.top.slice(0, 6).map((t) => [t.title, `${t.hours} h`])));
    parts.push(
      para(
        `<span style="font-size:11px;color:${C.muted}">${esc(
          [`direct ${m.direct} h`, m.transcodeHw ? `gpu transcode ${m.transcodeHw} h` : "", m.transcodeSw ? `cpu transcode ${m.transcodeSw} h` : "", ...r.watching.byDevice.slice(0, 3).map((d) => `${d.name} ${d.hours} h`)]
            .filter(Boolean)
            .join(" · "),
        )}</span>`,
      ),
    );
  }

  const lib = r.library;
  if (added || lib.requests.length || lib.downloadedGb || lib.streamedGb) {
    parts.push(h2("library"));
    parts.push(
      rows([
        ["movies", lib.movies.length ? lib.movies.join(", ") : null],
        ["shows", lib.shows.length ? lib.shows.map((s) => `${s.series} (${s.episodes})`).join(", ") : null],
        ["albums", lib.albums.length ? String(lib.albums.length) : null],
        ["requests", lib.requests.length ? lib.requests.map((q) => `${q.title} (${q.status})`).join(", ") : null],
        ["traffic", `${lib.downloadedGb} GB down · ${lib.streamedGb} GB streamed`],
      ]),
    );
    if (lib.albums.length) parts.push(para(`<span style="font-size:12px;color:${C.muted}">${lib.albums.map(esc).join(" · ")}</span>`));
  }

  const f = r.files;
  if (f?.books || f?.share) {
    parts.push(h2("files"));
    parts.push(
      rows([
        ["books", f.books ? `${f.books.total} in kavita${f.books.added.length ? `, +${f.books.added.length}` : ""}` : null],
        ...(f.share ? [["share", `${f.share.gb} GB`] as [string, string], ...f.share.folders.slice(0, 6).map((x) => [`  ${x.name}/`, `${x.gb} GB`] as [string, string])] : []),
      ]),
    );
    if (f.books?.added.length) parts.push(para(`<span style="font-size:12px;color:${C.muted}">${f.books.added.map(esc).join(" · ")}</span>`));
  }

  parts.push(close());
  return parts.join("\n");
}
