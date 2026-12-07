/**
 * Internal HTTP API (media network only, no published port) used by media-mcp. Bearer token required.
 *   GET /healthz
 *   GET /api/report?date=YYYY-MM-DD | ?from=YYYY-MM-DD&to=YYYY-MM-DD
 *   GET /api/now      current samples, open incidents, active streams
 *   GET /api/disk     disk usage, folder sizes, growth rate
 */
import type { Database } from "bun:sqlite";
import { timingSafeEqual } from "node:crypto";
import { buildReport, gb, mb, r1, weeksUntilFull } from "./report.js";
import { renderText } from "./render.js";
import { dayKey, dayRange, fmtLocal, nowSec } from "./time.js";

const GB = 1e9;

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function authorized(req: Request, token: string): boolean {
  const h = req.headers.get("authorization") ?? "";
  const got = Buffer.from(h.startsWith("Bearer ") ? h.slice(7) : "");
  const want = Buffer.from(token);
  return got.length === want.length && timingSafeEqual(got, want);
}

type ContainerRow = { name: string; state: string; health: string | null; up: number; cpu: number | null; mem: number | null };
type EventRow = { kind: string; subject: string; start_ts: number; detail: string | null };
type PlayRow = { user: string | null; device: string | null; client: string | null; title: string | null; method: string | null; paused: number };

function nowSnapshot(db: Database, tz: string) {
  const now = nowSec();
  const h = db.query<Record<string, number | null>, []>("SELECT * FROM host_samples ORDER BY ts DESC LIMIT 1").get();
  const ts = h?.ts ?? null;
  // Docker can fail on a tick the host sample survives: the newest container rows are then older than `ts`.
  const containersTs = db.query<{ ts: number | null }, []>("SELECT MAX(ts) AS ts FROM container_samples").get()?.ts ?? null;
  const containers = containersTs ? db.query<ContainerRow, [number]>("SELECT name, state, health, up, cpu, mem FROM container_samples WHERE ts = ? ORDER BY name").all(containersTs) : [];
  const open = db.query<EventRow, []>("SELECT kind, subject, start_ts, detail FROM events WHERE end_ts IS NULL ORDER BY start_ts").all();
  const plays = ts ? db.query<PlayRow, [number]>("SELECT user, device, client, title, method, paused FROM play_samples WHERE ts = ?").all(ts) : [];
  return {
    sampledAt: ts ? fmtLocal(tz, ts) : null,
    stale: ts === null || now - ts > 180,
    containersStale: ts !== null && containersTs !== ts,
    host: h && {
      cpuPct: r1(h.cpu),
      load1: h.load1,
      memUsedGb: gb(h.mem_used),
      memTotalGb: gb(h.mem_total),
      cpuTempC: r1(h.cpu_temp),
      gpuPct: h.gpu_util,
      gpuMemMb: h.gpu_mem_mb,
      gpuTempC: h.gpu_temp,
      onBattery: h.on_ac === 0,
      upSince: h.boot_ts ? fmtLocal(tz, h.boot_ts) : null,
    },
    containers: containers.map((c) => ({ name: c.name, state: c.state, health: c.health, up: !!c.up, cpuPct: r1(c.cpu), memMb: mb(c.mem) })),
    openIncidents: open.map((e) => ({ kind: e.kind, subject: e.subject, since: fmtLocal(tz, e.start_ts), minutes: Math.round((now - e.start_ts) / 60), detail: e.detail })),
    streams: plays.map((p) => ({ ...p, paused: !!p.paused })),
  };
}

function diskSnapshot(db: Database) {
  const h = db.query<{ ts: number; disk_used: number; disk_total: number }, []>("SELECT ts, disk_used, disk_total FROM host_samples WHERE disk_used IS NOT NULL ORDER BY ts DESC LIMIT 1").get();
  const weekAgo = db.query<{ hour: number; disk_used: number }, [number]>("SELECT hour, disk_used FROM host_hourly WHERE hour >= ? AND disk_used IS NOT NULL ORDER BY hour ASC LIMIT 1").get(nowSec() - 7 * 86400);
  const dirs = db.query<{ name: string; bytes: number; files: number }, []>("SELECT name, bytes, files FROM dir_sizes WHERE ts = (SELECT MAX(ts) FROM dir_sizes)").all();
  const free = h ? (h.disk_total - h.disk_used) / GB : null;
  const spanDays = h && weekAgo ? (h.ts - weekAgo.hour) / 86400 : 0;
  const perWeek = h && weekAgo && spanDays >= 1 ? ((h.disk_used - weekAgo.disk_used) / GB / spanDays) * 7 : null;
  return {
    usedGb: gb(h?.disk_used),
    totalGb: gb(h?.disk_total),
    freeGb: r1(free),
    freePct: h && free !== null ? r1(((free * GB) / h.disk_total) * 100) : null,
    growthGbPerWeek: r1(perWeek),
    weeksUntilFull: free === null ? null : weeksUntilFull(free, perWeek),
    folders: dirs.map((d) => ({
      name: d.name,
      gb: gb(d.bytes),
      files: d.files,
      note: d.name === "torrents-only" ? "torrent files not hardlinked into the library (extra space used by seeding)" : undefined,
    })),
    note: "Imports are hardlinks: a file in torrents/ and in the library is stored once, so folder sizes overlap.",
  };
}

function reportResponse(db: Database, tz: string, q: URLSearchParams): Response {
  const date = q.get("date");
  const from = date ?? q.get("from") ?? dayKey(tz, nowSec());
  const to = date ?? q.get("to") ?? from;
  const { start, end } = dayRange(tz, from, to);
  if (end - start > 400 * 86400) return json(400, { error: "range too long (max 400 days)" });
  const report = buildReport(db, { tz, from, to, now: nowSec() });
  return json(200, { report, text: renderText(report) });
}

function route(db: Database, tz: string, url: URL): Response {
  switch (url.pathname) {
    case "/api/now":
      return json(200, nowSnapshot(db, tz));
    case "/api/disk":
      return json(200, diskSnapshot(db));
    case "/api/report":
      return reportResponse(db, tz, url.searchParams);
    default:
      return json(404, { error: "not_found" });
  }
}

export function createHandler(db: Database, tz: string, token: string): (req: Request) => Response {
  return (req) => {
    const url = new URL(req.url);
    if (url.pathname === "/healthz") return json(200, { ok: true });
    if (req.method !== "GET") return json(405, { error: "method_not_allowed" });
    if (!authorized(req, token)) return json(401, { error: "unauthorized" });
    try {
      return route(db, tz, url);
    } catch (e) {
      const msg = e instanceof Error ? e.message : "error";
      // Our own validation errors are safe to return; anything else is generic.
      const safe = /^(invalid date|the end date|that range)/.test(msg);
      if (!safe) console.error("[api]", msg);
      return json(safe ? 400 : 500, { error: safe ? msg : "server_error" });
    }
  };
}
