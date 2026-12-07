/** Builds a report for a range of local days from the rollups, events, plays and library tables. */
import type { Database } from "bun:sqlite";
import type { FilesSummary } from "./collect/files.js";
import { kvGet } from "./db.js";
import { addDays, dayRange, fmtLocal } from "./time.js";

const GB = 1e9;
export const r1 = (n: number | null | undefined): number | null => (n === null || n === undefined || !Number.isFinite(n) ? null : Math.round(n * 10) / 10);
/** Bytes as GB with one decimal / as whole MB; unknown stays null. */
export const gb = (bytes: number | null | undefined): number | null => r1((bytes ?? NaN) / GB);
export const mb = (bytes: number | null): number | null => (bytes === null ? null : Math.round(bytes / 1e6));
export const weeksUntilFull = (freeGb: number, gbPerWeek: number | null): number | null => (gbPerWeek !== null && gbPerWeek > 0.05 ? r1(freeGb / gbPerWeek) : null);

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
    requests: { title: string; kind: string; status: string; at: string }[];
    downloadedGb: number;
    streamedGb: number;
  };
  /** Books and file share; filled in by the caller that sends the report, not by buildReport. */
  files?: FilesSummary;
  previous: { uptimePct: number | null; cpuAvg: number | null; watchHours: number; downloadedGb: number; added: number } | null;
}

export interface ReportQuery {
  tz: string;
  /** First and last local day (YYYY-MM-DD), inclusive. */
  from: string;
  to: string;
  now: number;
}

/** The queried range as UTC seconds [start, end). */
interface Span {
  db: Database;
  tz: string;
  start: number;
  end: number;
  now: number;
}

export const addedCount = (r: Report): number => r.library.movies.length + r.library.shows.reduce((a, s) => a + s.episodes, 0) + r.library.albums.length;

type HostTotals = Record<string, number | null>;

function hostTotals({ db, start, end }: Span): HostTotals {
  const totals = db.query<HostTotals, [number, number]>(
    `SELECT SUM(minutes) AS up, SUM(cpu_avg * samples) / SUM(samples) AS cpu, MAX(cpu_max) AS cpu_max,
        SUM(load_avg * samples) / SUM(samples) AS load, SUM(mem_avg * samples) / SUM(samples) AS mem, MAX(mem_max) AS mem_max,
        MAX(mem_total) AS mem_total, MAX(cpu_temp_max) AS cpu_temp_max,
        SUM(gpu_avg * samples) / SUM(samples) AS gpu, MAX(gpu_max) AS gpu_max, MAX(gpu_mem_max) AS gpu_mem_max,
        MAX(gpu_temp_max) AS gpu_temp_max, SUM(gpu_power_avg * samples) / SUM(samples) AS gpu_power,
        SUM(battery_minutes) AS battery
       FROM host_hourly WHERE hour >= ? AND hour < ?`,
  );
  return totals.get(start, end) ?? {};
}

function hostSection({ db, tz, start, end }: Span, hh: HostTotals, m: { expectedMin: number; downMinutes: number }): Report["host"] {
  const upMin = Math.min(hh.up ?? 0, m.expectedMin);
  const busiest = db
    .query<{ hour: number; cpu_avg: number }, [number, number]>("SELECT hour, cpu_avg FROM host_hourly WHERE hour >= ? AND hour < ? AND cpu_avg IS NOT NULL ORDER BY cpu_avg DESC LIMIT 1")
    .get(start, end);
  const reboots = db.query<{ n: number }, [number, number]>("SELECT COUNT(*) AS n FROM events WHERE kind = 'reboot' AND start_ts >= ? AND start_ts < ?").get(start, end);
  return {
    uptimePct: m.expectedMin > 0 ? r1((upMin / m.expectedMin) * 100) : null,
    downMinutes: m.downMinutes,
    reboots: reboots?.n ?? 0,
    cpu: { avg: r1(hh.cpu), max: r1(hh.cpu_max), busiestHour: busiest ? `${fmtLocal(tz, busiest.hour)} (${r1(busiest.cpu_avg)}%)` : null },
    load: { avg: r1(hh.load) },
    mem: { avgGb: gb(hh.mem), maxGb: gb(hh.mem_max), totalGb: gb(hh.mem_total) },
    cpuTempMax: r1(hh.cpu_temp_max),
    gpu: { avg: r1(hh.gpu), max: r1(hh.gpu_max), memMaxMb: hh.gpu_mem_max ?? null, tempMax: r1(hh.gpu_temp_max), powerAvgW: r1(hh.gpu_power) },
    batteryMinutes: Math.round(hh.battery ?? 0),
  };
}

function diskSection({ db, start, end }: Span, coveredDays: number): Report["disk"] {
  const where = "FROM host_hourly WHERE hour >= ? AND hour < ? AND disk_used IS NOT NULL ORDER BY hour";
  const first = db.query<{ disk_used: number }, [number, number]>(`SELECT disk_used ${where} ASC LIMIT 1`).get(start, end);
  const last = db.query<{ disk_used: number; disk_total: number }, [number, number]>(`SELECT disk_used, disk_total ${where} DESC LIMIT 1`).get(start, end);
  if (!first || !last) return { usedGb: null, totalGb: null, freeGb: null, freePct: null, growthGb: null, weeksUntilFull: null };
  const growth = (last.disk_used - first.disk_used) / GB;
  const freeGb = (last.disk_total - last.disk_used) / GB;
  return {
    usedGb: gb(last.disk_used),
    totalGb: gb(last.disk_total),
    freeGb: r1(freeGb),
    freePct: r1((freeGb * GB * 100) / last.disk_total),
    growthGb: r1(growth),
    weeksUntilFull: weeksUntilFull(freeGb, coveredDays >= 1 ? (growth / coveredDays) * 7 : null),
  };
}

interface ServiceRow {
  name: string;
  s: number;
  u: number;
  cpu: number | null;
  cpu_max: number | null;
  mem: number | null;
  mem_max: number | null;
  rx: number | null;
  tx: number | null;
}

function servicesIn({ db, start, end }: Span): Report["services"] {
  return db
    .query<ServiceRow, [number, number]>(
      `SELECT name, SUM(samples) AS s, SUM(up_samples) AS u, SUM(cpu_avg * samples) / SUM(samples) AS cpu, MAX(cpu_max) AS cpu_max,
        SUM(mem_avg * samples) / SUM(samples) AS mem, MAX(mem_max) AS mem_max, SUM(rx) AS rx, SUM(tx) AS tx
       FROM container_hourly WHERE hour >= ? AND hour < ? GROUP BY name`,
    )
    .all(start, end)
    .map((s) => ({
      name: s.name,
      uptimePct: s.s ? r1((s.u / s.s) * 100) : null,
      cpuAvg: r1(s.cpu),
      cpuMax: r1(s.cpu_max),
      memAvgMb: mb(s.mem),
      memMaxMb: mb(s.mem_max),
      rxGb: gb(s.rx) ?? 0,
      txGb: gb(s.tx) ?? 0,
    }))
    .sort((a, b) => (b.cpuAvg ?? 0) - (a.cpuAvg ?? 0));
}

interface EventRow {
  kind: string;
  subject: string;
  start_ts: number;
  end_ts: number | null;
  detail: string | null;
}

function incidentsIn({ db, tz, start, end, now }: Span): Incident[] {
  return db
    .query<EventRow, [number, number]>("SELECT kind, subject, start_ts, end_ts, detail FROM events WHERE kind != 'reboot' AND start_ts < ? AND (end_ts IS NULL OR end_ts >= ?) ORDER BY start_ts")
    .all(end, start)
    .map((e) => ({
      kind: e.kind,
      subject: e.subject,
      start: fmtLocal(tz, e.start_ts),
      end: e.end_ts === null ? null : fmtLocal(tz, e.end_ts),
      minutes: Math.round(((e.end_ts ?? now) - e.start_ts) / 60),
      detail: e.detail,
    }));
}

const hours = (minutes: number): number => r1(minutes / 60) ?? 0;

/** Paused time does not count. */
function watchingIn({ db, start, end }: Span): Report["watching"] {
  const where = "FROM play_samples WHERE ts >= ? AND ts < ? AND paused = 0";
  const total = db.query<{ m: number }, [number, number]>(`SELECT COALESCE(SUM(minutes), 0) AS m ${where}`).get(start, end);
  const grouped = (col: string) =>
    db
      .query<{ name: string | null; m: number }, [number, number]>(`SELECT ${col} AS name, SUM(minutes) AS m ${where} GROUP BY ${col} ORDER BY m DESC LIMIT 8`)
      .all(start, end)
      .map((x) => ({ name: x.name || "unknown", hours: hours(x.m) }));
  const top = db
    .query<{ t: string; kind: string; m: number; n: number }, [number, number]>(`SELECT COALESCE(series, title) AS t, kind, SUM(minutes) AS m, COUNT(DISTINCT item_id) AS n ${where} GROUP BY t ORDER BY m DESC LIMIT 10`)
    .all(start, end);
  const byMethod = db.query<{ method: string; m: number }, [number, number]>(`SELECT method, SUM(minutes) AS m ${where} GROUP BY method`).all(start, end);
  const methods: Record<string, number | undefined> = Object.fromEntries(byMethod.map((x) => [x.method, hours(x.m)]));
  return {
    hours: hours(total?.m ?? 0),
    byUser: grouped("user"),
    byDevice: grouped("device || ' (' || client || ')'"),
    top: top.map((x) => ({ title: x.t, kind: x.kind, hours: hours(x.m), items: x.n })),
    methods: { direct: methods.direct ?? 0, transcodeHw: methods["transcode-hw"] ?? 0, transcodeSw: methods["transcode-sw"] ?? 0 },
  };
}

function libraryIn({ db, tz, start, end }: Span, services: Report["services"]): Report["library"] {
  const adds = db.query<{ kind: string; title: string; series: string | null }, [number, number]>("SELECT kind, title, series FROM library_adds WHERE ts >= ? AND ts < ? ORDER BY ts").all(start, end);
  const shows = new Map<string, number>();
  for (const a of adds) if (a.kind === "Episode") shows.set(a.series ?? "?", (shows.get(a.series ?? "?") ?? 0) + 1);
  const requests = db
    .query<{ ts: number; kind: string; title: string; status: string }, [number, number]>("SELECT ts, kind, title, status FROM requests WHERE ts >= ? AND ts < ? ORDER BY ts")
    .all(start, end);
  const service = (name: string) => services.find((s) => s.name === name);
  return {
    movies: adds.filter((a) => a.kind === "Movie").map((a) => a.title),
    shows: [...shows].map(([series, episodes]) => ({ series, episodes })).sort((a, b) => b.episodes - a.episodes),
    albums: adds.filter((a) => a.kind === "MusicAlbum").map((a) => (a.series ? `${a.series} - ${a.title}` : a.title)),
    requests: requests.map((q) => ({ title: q.title || "(title unavailable)", kind: q.kind, status: q.status, at: fmtLocal(tz, q.ts) })),
    downloadedGb: service("qbittorrent")?.rxGb ?? 0,
    streamedGb: service("jellyfin")?.txGb ?? 0,
  };
}

function build(db: Database, { tz, from, to, now }: ReportQuery): Report {
  const { start, end } = dayRange(tz, from, to);
  if (start > now) throw new Error("that range is in the future");
  const firstSample = Number(kvGet(db, "first_sample_ts") ?? 0) || null;
  const coveredFrom = firstSample !== null && firstSample > start && firstSample < end ? fmtLocal(tz, firstSample) : null;
  const expectedMin = Math.max(0, (Math.min(end, now) - Math.max(start, firstSample ?? start)) / 60);
  const span: Span = { db, tz, start, end, now };
  const hh = hostTotals(span);
  const disk = diskSection(span, expectedMin / 1440);
  const services = servicesIn(span);
  const incidents = incidentsIn(span);
  const downMinutes = incidents.filter((i) => i.kind === "host_down").reduce((a, i) => a + i.minutes, 0);
  return {
    range: {
      from,
      to,
      label: from === to ? from : `${from} to ${to}`,
      days: Math.round((end - start) / 86400),
      partial: end > now || coveredFrom !== null,
      coveredFrom,
      hasData: disk.usedGb !== null || (hh.up ?? 0) > 0,
    },
    host: hostSection(span, hh, { expectedMin, downMinutes }),
    disk,
    services,
    incidents,
    watching: watchingIn(span),
    library: libraryIn(span, services),
    previous: null,
  };
}

/** The report for q.from..q.to, with a comparison to the same number of days just before it when those have data. */
export function buildReport(db: Database, q: ReportQuery): Report {
  const report = build(db, q);
  const from = addDays(q.from, -report.range.days);
  const to = addDays(q.from, -1);
  const prev = dayRange(q.tz, from, to);
  if (db.query<unknown, [number, number]>("SELECT 1 FROM host_hourly WHERE hour >= ? AND hour < ? LIMIT 1").get(prev.start, prev.end) !== null) {
    const p = build(db, { ...q, from, to });
    report.previous = { uptimePct: p.host.uptimePct, cpuAvg: p.host.cpu.avg, watchHours: p.watching.hours, downloadedGb: p.library.downloadedGb, added: addedCount(p) };
  }
  return report;
}
