/**
 * One tick per minute: store samples, track incidents, send alerts. One slow pass per hour: library additions,
 * Seerr requests, folder sizes, pruning. The weekly report goes out on the first tick after its slot.
 */
import type { Database } from "bun:sqlite";
import type { ContainerSample } from "./collect/docker.js";
import type { DirSize } from "./collect/dirs.js";
import type { FilesSummary } from "./collect/files.js";
import type { HostSample } from "./collect/host.js";
import type { LibraryAdd, Play, SeerrRequest } from "./collect/media.js";
import { kvGet, kvSet, prune, rollupHour } from "./db.js";
import type { Mailer } from "./mail.js";
import { buildReport } from "./report.js";
import { renderHtml, renderText } from "./render.js";
import { addDays, dayRange, fmtDuration, fmtLocal, localToUtc, parseDay, previousWeek } from "./time.js";

export interface Sources {
  host: () => HostSample;
  containers: () => Promise<ContainerSample[]>;
  plays: () => Promise<Play[]>;
  recentAdds: () => Promise<LibraryAdd[]>;
  requests: (known: Set<number>) => Promise<SeerrRequest[]>;
  dirSizes: () => Promise<DirSize[]>;
  /** Books added in [start, end) and share usage; read when a report is sent. */
  files: (start: number, end: number) => Promise<FilesSummary>;
}

export interface MonitorOptions {
  db: Database;
  sources: Sources;
  mail: Mailer;
  timezone: string;
  downMinutes: number;
  diskFreePct: number;
  weekly: { weekday: number; hour: number };
  log?: (msg: string) => void;
}

/** A gap longer than this between samples means the server (or homestats) was not running. */
const GAP_SEC = 180;
const ALERT_EVERY_SEC = 3600;

interface OpenEvent {
  id: number;
  start_ts: number;
  alerted: number;
  detail: string | null;
}

export class Monitor {
  private readonly log: (m: string) => void;

  constructor(private readonly o: MonitorOptions) {
    this.log = o.log ?? ((m) => console.log(`${new Date().toISOString()} ${m}`));
  }

  private get db(): Database {
    return this.o.db;
  }

  private openEvent(kind: string, subject: string): OpenEvent | null {
    return this.db.query("SELECT id, start_ts, alerted, detail FROM events WHERE kind = ? AND subject = ? AND end_ts IS NULL ORDER BY id DESC LIMIT 1").get(kind, subject) as OpenEvent | null;
  }

  private async send(subject: string, text: string, key?: string, now?: number): Promise<boolean> {
    if (key && now !== undefined) {
      const last = Number(kvGet(this.db, `alert_last:${key}`) ?? 0);
      if (now - last < ALERT_EVERY_SEC) return false;
    }
    try {
      await this.o.mail({ subject, text });
      if (key && now !== undefined) kvSet(this.db, `alert_last:${key}`, String(now));
      this.log(`mail sent: ${subject}`);
      return true;
    } catch (e) {
      this.log(`mail failed (${subject}): ${e instanceof Error ? e.message : "unknown"}`);
      return false;
    }
  }

  private at(ts: number): string {
    return fmtLocal(this.o.timezone, ts);
  }

  /** Opens/closes a condition event. Alerts when it has been open `alertAfterSec`; recovery mail only if alerted. */
  private async condition(kind: string, subject: string, active: boolean, now: number, alertAfterSec: number, msg: { down: string; up: string; detail: string }): Promise<void> {
    const open = this.openEvent(kind, subject);
    if (active && !open) {
      this.db.run("INSERT INTO events (kind, subject, start_ts, detail) VALUES (?, ?, ?, ?)", [kind, subject, now, msg.detail]);
    }
    const ev = this.openEvent(kind, subject);
    if (active && ev && !ev.alerted && now - ev.start_ts >= alertAfterSec) {
      const ok = await this.send(`[homeserver] ${msg.down}`, `${msg.down}\nSince ${this.at(ev.start_ts)} (${fmtDuration((now - ev.start_ts) / 60)}).\n${msg.detail}`, `${kind}:${subject}`, now);
      if (ok) this.db.run("UPDATE events SET alerted = 1 WHERE id = ?", [ev.id]);
    }
    if (!active && open) {
      this.db.run("UPDATE events SET end_ts = ? WHERE id = ?", [now, open.id]);
      if (open.alerted) {
        await this.send(`[homeserver] ${msg.up}`, `${msg.up}\nProblem lasted ${fmtDuration((now - open.start_ts) / 60)} (from ${this.at(open.start_ts)} to ${this.at(now)}).`);
      }
    }
  }

  async tick(now: number): Promise<void> {
    const db = this.db;
    const last = Number(kvGet(db, "last_sample_ts") ?? 0);
    if (!kvGet(db, "first_sample_ts")) kvSet(db, "first_sample_ts", String(now));
    if (!kvGet(db, "last_weekly")) kvSet(db, "last_weekly", previousWeek(this.o.timezone, now).from); // first report: next slot
    const interval = last ? Math.max(1, Math.min(now - last, 120)) : 60;

    const h = this.o.sources.host();

    // Server offline / reboot
    if (last && now - last > GAP_SEC) {
      const rebooted = h.bootTs !== null && h.bootTs > last;
      const detail = rebooted ? "server rebooted" : "homestats was not running";
      const r = db.run("INSERT INTO events (kind, subject, start_ts, end_ts, detail) VALUES ('host_down', 'server', ?, ?, ?)", [last, now, detail]);
      if (now - last >= this.o.downMinutes * 60) {
        const ok = await this.send(
          `[homeserver] Server was offline for ${fmtDuration((now - last) / 60)}`,
          `No samples from ${this.at(last)} to ${this.at(now)} (${fmtDuration((now - last) / 60)}): ${detail}.\nIt is back now.`,
        );
        if (ok) db.run("UPDATE events SET alerted = 1 WHERE id = ?", [r.lastInsertRowid]);
      }
    }
    const lastBoot = Number(kvGet(db, "boot_ts") ?? 0);
    if (h.bootTs !== null && lastBoot && Math.abs(h.bootTs - lastBoot) > 5) {
      db.run("INSERT INTO events (kind, subject, start_ts, end_ts, detail) VALUES ('reboot', 'server', ?, ?, 'server rebooted')", [h.bootTs, h.bootTs]);
    }
    if (h.bootTs !== null) kvSet(db, "boot_ts", String(h.bootTs));

    db.run(
      `INSERT OR REPLACE INTO host_samples VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [now, interval, h.cpu, h.load1, h.memUsed, h.memTotal, h.cpuTemp, h.gpuUtil, h.gpuMemMb, h.gpuTemp, h.gpuPower, h.diskUsed, h.diskTotal, h.onAc, h.bootTs],
    );

    // Containers
    let containers: ContainerSample[] | null = null;
    try {
      containers = await this.o.sources.containers();
    } catch (e) {
      this.log(`containers: ${e instanceof Error ? e.message : "failed"}`);
    }
    if (containers) {
      const ins = db.prepare("INSERT OR REPLACE INTO container_samples VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
      for (const c of containers) ins.run(now, c.name, c.state, c.health, c.up ? 1 : 0, c.cpu, c.mem, c.rx, c.tx);
      const names = new Set(containers.map((c) => c.name));
      for (const c of containers) {
        const why = c.state !== "running" ? `state: ${c.state}` : `health check: ${c.health}`;
        await this.condition("service_down", c.name, !c.up, now, this.o.downMinutes * 60, {
          down: `${c.name} is down`,
          up: `${c.name} recovered`,
          detail: why,
        });
      }
      // A container removed from the project (e.g. `docker compose rm`) closes its incident quietly.
      const open = db.query("SELECT id, subject FROM events WHERE kind = 'service_down' AND end_ts IS NULL").all() as { id: number; subject: string }[];
      for (const ev of open) if (!names.has(ev.subject)) db.run("UPDATE events SET end_ts = ? WHERE id = ?", [now, ev.id]);
    }

    // Disk and power
    if (h.diskUsed !== null && h.diskTotal) {
      const freePct = ((h.diskTotal - h.diskUsed) / h.diskTotal) * 100;
      const open = this.openEvent("disk_low", "data");
      const active = open ? freePct < this.o.diskFreePct + 2 : freePct < this.o.diskFreePct; // 2-point hysteresis
      await this.condition("disk_low", "data", active, now, 0, {
        down: `Disk almost full: ${freePct.toFixed(1)}% free`,
        up: `Disk space OK again: ${freePct.toFixed(1)}% free`,
        detail: `${((h.diskTotal - h.diskUsed) / 1e9).toFixed(1)} GB free of ${(h.diskTotal / 1e9).toFixed(0)} GB.`,
      });
    }
    if (h.onAc !== null) {
      await this.condition("on_battery", "power", h.onAc === 0, now, 120, {
        down: "Server is running on battery (power cut?)",
        up: "Server is back on mains power",
        detail: "The laptop's mains adapter reports offline.",
      });
    }

    // Playback
    try {
      const plays = await this.o.sources.plays();
      const ins = db.prepare("INSERT INTO play_samples VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
      for (const p of plays) ins.run(now, p.user, p.device, p.client, p.kind, p.title, p.series, p.itemId, p.method, p.paused ? 1 : 0, interval / 60);
    } catch (e) {
      this.log(`plays: ${e instanceof Error ? e.message : "failed"}`);
    }

    rollupHour(db, now);
    if (last && Math.floor(last / 3600) !== Math.floor(now / 3600)) rollupHour(db, last);
    kvSet(db, "last_sample_ts", String(now));

    if (now - Number(kvGet(db, "last_hourly") ?? 0) >= 3600) {
      kvSet(db, "last_hourly", String(now));
      await this.hourly(now);
    }
    await this.maybeWeekly(now);
  }

  async hourly(now: number): Promise<void> {
    const db = this.db;
    try {
      const adds = await this.o.sources.recentAdds();
      const ins = db.prepare("INSERT OR IGNORE INTO library_adds VALUES (?, ?, ?, ?, ?)");
      for (const a of adds) ins.run(a.itemId, a.ts, a.kind, a.title, a.series);
    } catch (e) {
      this.log(`library adds: ${e instanceof Error ? e.message : "failed"}`);
    }
    try {
      const known = new Set((db.query("SELECT id FROM requests WHERE title != ''").all() as { id: number }[]).map((r) => r.id));
      for (const r of await this.o.sources.requests(known)) {
        db.run(
          `INSERT INTO requests VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET status = excluded.status, title = CASE WHEN excluded.title != '' THEN excluded.title ELSE requests.title END`,
          [r.id, r.ts, r.kind, r.title, r.status, r.requestedBy],
        );
      }
    } catch (e) {
      this.log(`requests: ${e instanceof Error ? e.message : "failed"}`);
    }
    try {
      const ins = db.prepare("INSERT OR REPLACE INTO dir_sizes VALUES (?, ?, ?, ?)");
      for (const d of await this.o.sources.dirSizes()) ins.run(now, d.name, d.bytes, d.files);
    } catch (e) {
      this.log(`dir sizes: ${e instanceof Error ? e.message : "failed"}`);
    }
    prune(db, now);
  }

  /** Sends last week's report on the first tick at/after the weekly slot (catches up after downtime). */
  async maybeWeekly(now: number): Promise<void> {
    const tz = this.o.timezone;
    const week = previousWeek(tz, now);
    if (kvGet(this.db, "last_weekly") === week.from) return;
    const slotDay = parseDay(addDays(week.to, this.o.weekly.weekday)); // week.to is last Sunday
    const slot = localToUtc(tz, slotDay.y, slotDay.m, slotDay.d, this.o.weekly.hour);
    if (now < slot) return;
    await this.sendReport(week.from, week.to, now, "Weekly");
    kvSet(this.db, "last_weekly", week.from);
  }

  async sendReport(from: string, to: string, now: number, label: string): Promise<void> {
    const r = buildReport(this.db, this.o.timezone, from, to, now);
    if (!r.range.hasData) {
      this.log(`report skipped, no data: ${from}..${to}`);
      return;
    }
    const { start, end } = dayRange(this.o.timezone, from, to);
    try {
      r.files = await this.o.sources.files(start, end);
    } catch (e) {
      this.log(`files summary failed: ${e instanceof Error ? e.message : "unknown"}`);
    }
    await this.o.mail({ subject: `[homeserver] ${label} report ${r.range.label}`, text: renderText(r), html: renderHtml(r) });
    this.log(`report sent: ${from}..${to}`);
  }
}
