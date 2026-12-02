/**
 * Internal HTTP API (media network only, no published port) used by media-mcp. Bearer token required.
 *   GET /healthz
 *   GET /api/report?date=YYYY-MM-DD | ?from=YYYY-MM-DD&to=YYYY-MM-DD
 *   GET /api/now      current samples, open incidents, active streams
 *   GET /api/disk     disk usage, folder sizes, growth rate
 */
import type { Database } from "bun:sqlite";
import { timingSafeEqual } from "node:crypto";
import { buildReport } from "./report.js";
import { renderText } from "./render.js";
import { dayKey, dayRange, fmtLocal, nowSec } from "./time.js";

const GB = 1e9;
const r1 = (n: number | null | undefined) => (n === null || n === undefined || !Number.isFinite(n) ? null : Math.round(n * 10) / 10);

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function authorized(req: Request, token: string): boolean {
  const h = req.headers.get("authorization") ?? "";
  const got = Buffer.from(h.startsWith("Bearer ") ? h.slice(7) : "");
  const want = Buffer.from(token);
  return got.length === want.length && timingSafeEqual(got, want);
}

export function nowSnapshot(db: Database, tz: string, now = nowSec()) {
  const h = db.query("SELECT * FROM host_samples ORDER BY ts DESC LIMIT 1").get() as Record<string, number | null> | null;
  const ts = h?.ts ?? null;
  const containers = ts
    ? (db.query("SELECT name, state, health, up, cpu, mem FROM container_samples WHERE ts = (SELECT MAX(ts) FROM container_samples) ORDER BY name").all() as any[]).map((c) => ({
        name: c.name,
        state: c.state,
        health: c.health,
        up: !!c.up,
        cpuPct: r1(c.cpu),
        memMb: c.mem === null ? null : Math.round(c.mem / 1e6),
      }))
    : [];
  const open = (db.query("SELECT kind, subject, start_ts, detail FROM events WHERE end_ts IS NULL ORDER BY start_ts").all() as any[]).map((e) => ({
    kind: e.kind,
    subject: e.subject,
    since: fmtLocal(tz, e.start_ts),
    minutes: Math.round((now - e.start_ts) / 60),
    detail: e.detail,
  }));
  const plays = ts
    ? (db.query("SELECT user, device, client, title, method, paused FROM play_samples WHERE ts = ?").all(ts) as any[]).map((p) => ({ ...p, paused: !!p.paused }))
    : [];
  return {
    sampledAt: ts ? fmtLocal(tz, ts) : null,
    stale: ts === null || now - ts > 180,
    host: h && {
      cpuPct: r1(h.cpu),
      load1: h.load1,
      memUsedGb: r1((h.mem_used ?? NaN) / GB),
      memTotalGb: r1((h.mem_total ?? NaN) / GB),
      cpuTempC: r1(h.cpu_temp),
      gpuPct: h.gpu_util,
      gpuMemMb: h.gpu_mem_mb,
      gpuTempC: h.gpu_temp,
      onBattery: h.on_ac === 0,
      upSince: h.boot_ts ? fmtLocal(tz, h.boot_ts) : null,
    },
    containers,
    openIncidents: open,
    streams: plays,
  };
}

export function diskSnapshot(db: Database, now = nowSec()) {
  const h = db.query("SELECT ts, disk_used, disk_total FROM host_samples WHERE disk_used IS NOT NULL ORDER BY ts DESC LIMIT 1").get() as { ts: number; disk_used: number; disk_total: number } | null;
  const weekAgo = db.query("SELECT hour, disk_used FROM host_hourly WHERE hour >= ? AND disk_used IS NOT NULL ORDER BY hour ASC LIMIT 1").get(now - 7 * 86400) as { hour: number; disk_used: number } | null;
  const latestTs = (db.query("SELECT MAX(ts) AS t FROM dir_sizes").get() as { t: number | null }).t;
  const dirs = latestTs ? (db.query("SELECT name, bytes, files FROM dir_sizes WHERE ts = ?").all(latestTs) as { name: string; bytes: number; files: number }[]) : [];
  const free = h ? (h.disk_total - h.disk_used) / GB : null;
  const spanDays = h && weekAgo ? (h.ts - weekAgo.hour) / 86400 : 0;
  const perWeek = h && weekAgo && spanDays >= 1 ? ((h.disk_used - weekAgo.disk_used) / GB / spanDays) * 7 : null;
  return {
    usedGb: h ? r1(h.disk_used / GB) : null,
    totalGb: h ? r1(h.disk_total / GB) : null,
    freeGb: r1(free),
    freePct: h && free !== null ? r1(((free * GB) / h.disk_total) * 100) : null,
    growthGbPerWeek: r1(perWeek),
    weeksUntilFull: perWeek && perWeek > 0.05 && free !== null ? r1(free / perWeek) : null,
    folders: dirs.map((d) => ({
      name: d.name,
      gb: r1(d.bytes / GB),
      files: d.files,
      note: d.name === "torrents-only" ? "torrent files not hardlinked into the library (extra space used by seeding)" : undefined,
    })),
    note: "Imports are hardlinks: a file in torrents/ and in the library is stored once, so folder sizes overlap.",
  };
}

export function createHandler(db: Database, tz: string, token: string): (req: Request) => Response {
  return (req) => {
    const url = new URL(req.url);
    if (url.pathname === "/healthz") return json(200, { ok: true });
    if (req.method !== "GET") return json(405, { error: "method_not_allowed" });
    if (!authorized(req, token)) return json(401, { error: "unauthorized" });
    try {
      if (url.pathname === "/api/now") return json(200, nowSnapshot(db, tz));
      if (url.pathname === "/api/disk") return json(200, diskSnapshot(db));
      if (url.pathname === "/api/report") {
        const date = url.searchParams.get("date");
        const from = date ?? url.searchParams.get("from") ?? dayKey(tz, nowSec());
        const to = date ?? url.searchParams.get("to") ?? from;
        const { start, end } = dayRange(tz, from, to);
        if (end - start > 400 * 86400) return json(400, { error: "range too long (max 400 days)" });
        const report = buildReport(db, tz, from, to, nowSec());
        return json(200, { report, text: renderText(report) });
      }
      return json(404, { error: "not_found" });
    } catch (e) {
      const msg = e instanceof Error ? e.message : "error";
      // Our own validation errors are safe to return; anything else is generic.
      const safe = /^(invalid date|the end date|that range)/.test(msg);
      if (!safe) console.error("[api]", msg);
      return json(safe ? 400 : 500, { error: safe ? msg : "server_error" });
    }
  };
}
