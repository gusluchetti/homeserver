import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Raw one-minute samples are kept 30 days; hourly rollups, play samples and dir sizes 400 days;
 * events, library additions and requests are tiny and kept.
 */
const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS host_samples (
  ts INTEGER PRIMARY KEY,
  interval_s INTEGER NOT NULL,
  cpu REAL, load1 REAL, mem_used REAL, mem_total REAL, cpu_temp REAL,
  gpu_util REAL, gpu_mem_mb REAL, gpu_temp REAL, gpu_power REAL,
  disk_used REAL, disk_total REAL, on_ac INTEGER, boot_ts INTEGER
);
CREATE TABLE IF NOT EXISTS container_samples (
  ts INTEGER NOT NULL, name TEXT NOT NULL,
  state TEXT NOT NULL, health TEXT, up INTEGER NOT NULL,
  cpu REAL, mem REAL, rx REAL, tx REAL,
  PRIMARY KEY (ts, name)
);
CREATE TABLE IF NOT EXISTS play_samples (
  ts INTEGER NOT NULL, user TEXT, device TEXT, client TEXT, kind TEXT,
  title TEXT, series TEXT, item_id TEXT, method TEXT, paused INTEGER NOT NULL, minutes REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS play_ts ON play_samples(ts);
CREATE TABLE IF NOT EXISTS host_hourly (
  hour INTEGER PRIMARY KEY, samples INTEGER NOT NULL, minutes REAL NOT NULL,
  cpu_avg REAL, cpu_max REAL, load_avg REAL, mem_avg REAL, mem_max REAL, mem_total REAL,
  cpu_temp_avg REAL, cpu_temp_max REAL, gpu_avg REAL, gpu_max REAL, gpu_mem_max REAL, gpu_temp_max REAL,
  gpu_power_avg REAL, disk_used REAL, disk_total REAL, battery_minutes REAL
);
CREATE TABLE IF NOT EXISTS container_hourly (
  hour INTEGER NOT NULL, name TEXT NOT NULL, samples INTEGER NOT NULL, up_samples INTEGER NOT NULL,
  cpu_avg REAL, cpu_max REAL, mem_avg REAL, mem_max REAL, rx REAL, tx REAL,
  PRIMARY KEY (hour, name)
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL, subject TEXT NOT NULL,
  start_ts INTEGER NOT NULL, end_ts INTEGER,
  detail TEXT, alerted INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS events_open ON events(kind, subject, end_ts);
CREATE TABLE IF NOT EXISTS library_adds (
  item_id TEXT PRIMARY KEY, ts INTEGER NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, series TEXT
);
CREATE TABLE IF NOT EXISTS requests (
  id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, status TEXT
);
CREATE TABLE IF NOT EXISTS dir_sizes (
  ts INTEGER NOT NULL, name TEXT NOT NULL, bytes REAL NOT NULL, files INTEGER NOT NULL,
  PRIMARY KEY (ts, name)
);
CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
`;

export function openDb(path: string): Database {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true });
  db.exec(SCHEMA);
  // Databases from before 2026-12 carry a requested_by column that nothing ever filled.
  const cols = db.query<{ name: string }, []>("SELECT name FROM pragma_table_info('requests')").all();
  if (cols.some((c) => c.name === "requested_by")) db.exec("ALTER TABLE requests DROP COLUMN requested_by");
  return db;
}

export const kvGet = (db: Database, k: string): string | undefined => db.query<{ v: string }, [string]>("SELECT v FROM kv WHERE k = ?").get(k)?.v;

export const kvSet = (db: Database, k: string, v: string): void => {
  db.run("INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", [k, v]);
};

/** Recomputes the hourly rollups for the hour that contains `ts`. */
export function rollupHour(db: Database, ts: number): void {
  const hour = ts - (ts % 3600);
  const end = hour + 3600;
  db.run(
    `INSERT OR REPLACE INTO host_hourly
     SELECT ?, COUNT(*), SUM(interval_s) / 60.0,
       AVG(cpu), MAX(cpu), AVG(load1), AVG(mem_used), MAX(mem_used), MAX(mem_total),
       AVG(cpu_temp), MAX(cpu_temp), AVG(gpu_util), MAX(gpu_util), MAX(gpu_mem_mb), MAX(gpu_temp),
       AVG(gpu_power),
       (SELECT disk_used FROM host_samples WHERE ts >= ? AND ts < ? ORDER BY ts DESC LIMIT 1),
       MAX(disk_total),
       SUM(CASE WHEN on_ac = 0 THEN interval_s ELSE 0 END) / 60.0
     FROM host_samples WHERE ts >= ? AND ts < ? HAVING COUNT(*) > 0`,
    [hour, hour, end, hour, end],
  );
  db.run(
    `INSERT OR REPLACE INTO container_hourly
     SELECT ?, name, COUNT(*), SUM(up), AVG(cpu), MAX(cpu), AVG(mem), MAX(mem), SUM(rx), SUM(tx)
     FROM container_samples WHERE ts >= ? AND ts < ? GROUP BY name`,
    [hour, hour, end],
  );
}

export function prune(db: Database, now: number): void {
  const raw = now - 30 * 86400;
  const long = now - 400 * 86400;
  db.run("DELETE FROM host_samples WHERE ts < ?", [raw]);
  db.run("DELETE FROM container_samples WHERE ts < ?", [raw]);
  db.run("DELETE FROM host_hourly WHERE hour < ?", [long]);
  db.run("DELETE FROM container_hourly WHERE hour < ?", [long]);
  db.run("DELETE FROM play_samples WHERE ts < ?", [long]);
  db.run("DELETE FROM dir_sizes WHERE ts < ?", [long]);
}
