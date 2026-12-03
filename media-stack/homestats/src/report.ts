/** Builds a report for a range of local days from the rollups, events, plays and library tables. */
import type { Database } from "bun:sqlite";
import type { FilesSummary } from "./collect/files.js";
import { kvGet } from "./db.js";
import { addDays, dayRange, fmtLocal, parseDay } from "./time.js";

const GB = 1e9;
const r1 = (n: number | null | undefined): number | null => (n === null || n === undefined || !Number.isFinite(n) ? null : Math.round(n * 10) / 10);

export interface Incident {
  kind: string;
  subject: string;
  start: string;
  end: string | null;
  minutes: number;
  detail: string | null;
}

export interface Report {
  /** hasData: any samples at all in the range (none before homestats started, or while the server was off). */
  range: { from: string; to: string; label: string; days: number; partial: boolean; coveredFrom: string | null; hasData: boolean };
  host: {
    uptimePct: number | null;
    downMinutes: number;
    reboots: number;
    cpu: { avg: number | null; max: number | null; busiestHour: string | null };
    load: { avg: number | null };
    mem: { avgGb: number | null; maxGb: number | null; totalGb: number | null };
    cpuTempMax: number | null;
    gpu: { avg: number | null; max: number | null; memMaxMb: number | null; tempMax: number | null; powerAvgW: number | null };
    batteryMinutes: number;
  };
  disk: { usedGb: number | null; totalGb: number | null; freeGb: number | null; freePct: number | null; growthGb: number | null; weeksUntilFull: number | null };
  services: { name: string; uptimePct: number | null; cpuAvg: number | null; cpuMax: number | null; memAvgMb: number | null; memMaxMb: number | null; rxGb: number; txGb: number }[];
  incidents: Incident[];
  watching: {
    hours: number;
    byUser: { name: string; hours: number }[];
    byDevice: { name: string; hours: number }[];
    top: { title: string; kind: string; hours: number; items: number }[];
    methods: { direct: number; transcodeHw: number; transcodeSw: number };
  };
  library: {
    movies: string[];
    shows: { series: string; episodes: number }[];
    albums: string[];
    requests: { title: string; kind: string; status: string; by: string; at: string }[];
    downloadedGb: number;
    streamedGb: number;
  };
  /** Books and file share; filled in by the caller that sends the report, not by buildReport. */
  files?: FilesSummary;
  previous: { uptimePct: number | null; cpuAvg: number | null; watchHours: number; downloadedGb: number; added: number } | null;
}

export function buildReport(db: Database, tz: string, from: string, to: string, now: number, withPrevious = true): Report {
  parseDay(from);
  parseDay(to);
  const { start, end } = dayRange(tz, from, to);
  if (start > now) throw new Error("that range is in the future");
  const firstSample = Number(kvGet(db, "first_sample_ts") ?? 0) || null;
  const effEnd = Math.min(end, now);
  const effStart = firstSample ? Math.max(start, firstSample) : start;
  const expectedMin = Math.max(0, (effEnd - effStart) / 60);
  const days = Math.round((end - start) / 86400);

  // ---- host
  const hh = db
    .query(
      `SELECT SUM(minutes) AS up, SUM(cpu_avg * samples) / SUM(samples) AS cpu, MAX(cpu_max) AS cpu_max,
        SUM(load_avg * samples) / SUM(samples) AS load, SUM(mem_avg * samples) / SUM(samples) AS mem, MAX(mem_max) AS mem_max,
        MAX(mem_total) AS mem_total, MAX(cpu_temp_max) AS cpu_temp_max,
        SUM(gpu_avg * samples) / SUM(samples) AS gpu, MAX(gpu_max) AS gpu_max, MAX(gpu_mem_max) AS gpu_mem_max,
        MAX(gpu_temp_max) AS gpu_temp_max, SUM(gpu_power_avg * samples) / SUM(samples) AS gpu_power,
        SUM(battery_minutes) AS battery
       FROM host_hourly WHERE hour >= ? AND hour < ?`,
    )
    .get(start, end) as Record<string, number | null>;
  const upMin = Math.min(Number(hh.up ?? 0), expectedMin);
  const busiest = db.query("SELECT hour, cpu_avg FROM host_hourly WHERE hour >= ? AND hour < ? ORDER BY cpu_avg DESC LIMIT 1").get(start, end) as { hour: number; cpu_avg: number } | null;
  const reboots = (db.query("SELECT COUNT(*) AS n FROM events WHERE kind = 'reboot' AND start_ts >= ? AND start_ts < ?").get(start, end) as { n: number }).n;

  // ---- disk
  const firstDisk = db.query("SELECT disk_used FROM host_hourly WHERE hour >= ? AND hour < ? AND disk_used IS NOT NULL ORDER BY hour ASC LIMIT 1").get(start, end) as { disk_used: number } | null;
  const lastDisk = db.query("SELECT disk_used, disk_total FROM host_hourly WHERE hour >= ? AND hour < ? AND disk_used IS NOT NULL ORDER BY hour DESC LIMIT 1").get(start, end) as { disk_used: number; disk_total: number } | null;
  const growth = firstDisk && lastDisk ? (lastDisk.disk_used - firstDisk.disk_used) / GB : null;
  const freeGb = lastDisk ? (lastDisk.disk_total - lastDisk.disk_used) / GB : null;
  const coveredDays = expectedMin / 1440;
  const perWeek = growth !== null && coveredDays >= 1 ? (growth / coveredDays) * 7 : null;

  // ---- services
  const services = (
    db
      .query(
        `SELECT name, SUM(samples) AS s, SUM(up_samples) AS u, SUM(cpu_avg * samples) / SUM(samples) AS cpu, MAX(cpu_max) AS cpu_max,
          SUM(mem_avg * samples) / SUM(samples) AS mem, MAX(mem_max) AS mem_max, SUM(rx) AS rx, SUM(tx) AS tx
         FROM container_hourly WHERE hour >= ? AND hour < ? GROUP BY name`,
      )
      .all(start, end) as Record<string, any>[]
  )
    .map((s) => ({
      name: String(s.name),
      uptimePct: s.s ? r1((s.u / s.s) * 100) : null,
      cpuAvg: r1(s.cpu),
      cpuMax: r1(s.cpu_max),
      memAvgMb: s.mem === null ? null : Math.round(s.mem / 1e6),
      memMaxMb: s.mem_max === null ? null : Math.round(s.mem_max / 1e6),
      rxGb: r1((s.rx ?? 0) / GB) ?? 0,
      txGb: r1((s.tx ?? 0) / GB) ?? 0,
    }))
    .sort((a, b) => (b.cpuAvg ?? 0) - (a.cpuAvg ?? 0));

  // ---- incidents
  const incidents: Incident[] = (
    db
      .query("SELECT kind, subject, start_ts, end_ts, detail FROM events WHERE kind != 'reboot' AND start_ts < ? AND (end_ts IS NULL OR end_ts >= ?) ORDER BY start_ts")
      .all(end, start) as { kind: string; subject: string; start_ts: number; end_ts: number | null; detail: string | null }[]
  ).map((e) => ({
    kind: e.kind,
    subject: e.subject,
    start: fmtLocal(tz, e.start_ts),
    end: e.end_ts === null ? null : fmtLocal(tz, e.end_ts),
    minutes: Math.round(((e.end_ts ?? now) - e.start_ts) / 60),
    detail: e.detail,
  }));
  const downMinutes = incidents.filter((i) => i.kind === "host_down").reduce((a, i) => a + i.minutes, 0);

  // ---- watching (paused time does not count)
  const playWhere = "FROM play_samples WHERE ts >= ? AND ts < ? AND paused = 0";
  const total = (db.query(`SELECT COALESCE(SUM(minutes), 0) AS m ${playWhere}`).get(start, end) as { m: number }).m;
  const grouped = (col: string) =>
    (db.query(`SELECT ${col} AS name, SUM(minutes) AS m ${playWhere} GROUP BY ${col} ORDER BY m DESC LIMIT 8`).all(start, end) as { name: string; m: number }[]).map((x) => ({
      name: x.name || "unknown",
      hours: r1(x.m / 60) ?? 0,
    }));
  const top = (
    db
      .query(`SELECT COALESCE(series, title) AS t, kind, SUM(minutes) AS m, COUNT(DISTINCT item_id) AS n ${playWhere} GROUP BY t ORDER BY m DESC LIMIT 10`)
      .all(start, end) as { t: string; kind: string; m: number; n: number }[]
  ).map((x) => ({ title: x.t, kind: x.kind, hours: r1(x.m / 60) ?? 0, items: x.n }));
  const methods = Object.fromEntries(
    (db.query(`SELECT method, SUM(minutes) AS m ${playWhere} GROUP BY method`).all(start, end) as { method: string; m: number }[]).map((x) => [x.method, r1(x.m / 60) ?? 0]),
  );

  // ---- library
  const adds = db.query("SELECT kind, title, series FROM library_adds WHERE ts >= ? AND ts < ? ORDER BY ts").all(start, end) as { kind: string; title: string; series: string | null }[];
  const showMap = new Map<string, number>();
  for (const a of adds) if (a.kind === "Episode") showMap.set(a.series ?? "?", (showMap.get(a.series ?? "?") ?? 0) + 1);
  const requests = (db.query("SELECT ts, kind, title, status, requested_by FROM requests WHERE ts >= ? AND ts < ? ORDER BY ts").all(start, end) as any[]).map((q) => ({
    title: q.title || "(title unavailable)",
    kind: q.kind,
    status: q.status,
    by: q.requested_by,
    at: fmtLocal(tz, q.ts),
  }));
  const svc = (n: string) => services.find((s) => s.name === n);

  const report: Report = {
    range: {
      from,
      to,
      label: from === to ? from : `${from} to ${to}`,
      days,
      partial: end > now || (firstSample !== null && firstSample > start && firstSample < end),
      coveredFrom: firstSample && firstSample > start && firstSample < end ? fmtLocal(tz, firstSample) : null,
      hasData: lastDisk !== null || Number(hh.up ?? 0) > 0,
    },
    host: {
      uptimePct: expectedMin > 0 ? r1((upMin / expectedMin) * 100) : null,
      downMinutes,
      reboots,
      cpu: { avg: r1(hh.cpu), max: r1(hh.cpu_max), busiestHour: busiest ? `${fmtLocal(tz, busiest.hour)} (${r1(busiest.cpu_avg)}%)` : null },
      load: { avg: r1(hh.load) },
      mem: { avgGb: r1((hh.mem ?? NaN) / GB), maxGb: r1((hh.mem_max ?? NaN) / GB), totalGb: r1((hh.mem_total ?? NaN) / GB) },
      cpuTempMax: r1(hh.cpu_temp_max),
      gpu: { avg: r1(hh.gpu), max: r1(hh.gpu_max), memMaxMb: hh.gpu_mem_max ?? null, tempMax: r1(hh.gpu_temp_max), powerAvgW: r1(hh.gpu_power) },
      batteryMinutes: Math.round(Number(hh.battery ?? 0)),
    },
    disk: {
      usedGb: lastDisk ? r1(lastDisk.disk_used / GB) : null,
      totalGb: lastDisk ? r1(lastDisk.disk_total / GB) : null,
      freeGb: r1(freeGb),
      freePct: lastDisk && freeGb !== null ? r1((freeGb * GB * 100) / lastDisk.disk_total) : null,
      growthGb: r1(growth),
      weeksUntilFull: perWeek && perWeek > 0.05 && freeGb !== null ? r1(freeGb / perWeek) : null,
    },
    services,
    incidents,
    watching: {
      hours: r1(total / 60) ?? 0,
      byUser: grouped("user"),
      byDevice: grouped("device || ' (' || client || ')'"),
      top,
      methods: { direct: methods.direct ?? 0, transcodeHw: methods["transcode-hw"] ?? 0, transcodeSw: methods["transcode-sw"] ?? 0 },
    },
    library: {
      movies: adds.filter((a) => a.kind === "Movie").map((a) => a.title),
      shows: [...showMap].map(([series, episodes]) => ({ series, episodes })).sort((a, b) => b.episodes - a.episodes),
      albums: adds.filter((a) => a.kind === "MusicAlbum").map((a) => (a.series ? `${a.series} - ${a.title}` : a.title)),
      requests,
      downloadedGb: svc("qbittorrent")?.rxGb ?? 0,
      streamedGb: svc("jellyfin")?.txGb ?? 0,
    },
    previous: null,
  };

  if (withPrevious) {
    const pFrom = addDays(from, -days);
    const pTo = addDays(from, -1);
    const pr = dayRange(tz, pFrom, pTo);
    const hasData = db.query("SELECT 1 FROM host_hourly WHERE hour >= ? AND hour < ? LIMIT 1").get(pr.start, pr.end);
    if (hasData) {
      const p = buildReport(db, tz, pFrom, pTo, now, false);
      report.previous = {
        uptimePct: p.host.uptimePct,
        cpuAvg: p.host.cpu.avg,
        watchHours: p.watching.hours,
        downloadedGb: p.library.downloadedGb,
        added: p.library.movies.length + p.library.shows.reduce((a, s) => a + s.episodes, 0) + p.library.albums.length,
      };
    }
  }
  return report;
}
