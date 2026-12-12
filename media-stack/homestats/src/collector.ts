/**
 * One tick per minute: store samples, track incidents (down, out of memory, disk, power), send alerts. One slow pass per hour: library additions,
 * titles added to Sonarr/Radarr, folder sizes, pruning. The weekly report goes out on the first tick after its slot.
 */
import type { Database } from "bun:sqlite";
import type { ContainerSample } from "./collect/docker.js";
import type { DirSize } from "./collect/dirs.js";
import type { FilesSummary } from "./collect/files.js";
import type { HostSample } from "./collect/host.js";
import type { LibraryAdd, MediaRequest, Play } from "./collect/media.js";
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
  requests: () => Promise<MediaRequest[]>;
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
  memFreePct: number;
  weekly: { weekday: number; hour: number };
  log?: (msg: string) => void;
}

/** A gap longer than this between samples means the server (or homestats) was not running. */
const GAP_SEC = 180;
const ALERT_EVERY_SEC = 3600;
/** After the weekly report fails to send, wait this long before trying again. */
const WEEKLY_RETRY_SEC = 3600;

const mb = (bytes: number): string => `${(bytes / 2 ** 20).toFixed(0)} MB`;

/** For the mail about a kill or a crash: how the service is doing now, and what to do if it keeps happening. */
function nowAndNext(c: ContainerSample): string {
  const use = c.mem === null ? "" : `, using ${mb(c.mem)}${c.memLimit ? ` of ${mb(c.memLimit)}` : ""}`;
  return [
    `Now: ${c.state}${c.health ? ` (${c.health})` : ""}${use}.`,
    "",
    "What to do",
    "- Once: nothing. Docker restarts a service whose main process dies.",
    "- It keeps happening (this mail comes hourly at most): the limit is too tight, or the service leaks.",
    `    what it was doing:  docker logs --tail 100 ${c.name}`,
    `    raise the limit:    mem_limit of ${c.name} in media-stack/compose.yaml, then  docker compose up -d ${c.name}`,
    "- It is down and stays down: a \"is down\" mail follows after the usual wait.",
  ].join("\n");
}

interface OpenEvent {
  id: number;
  start_ts: number;
  alerted: number;
  detail: string | null;
}

/** A problem that is either present or not on each tick; `down`/`up` are the alert and recovery subjects. */
interface Condition {
  kind: string;
  subject: string;
  /** Added to the alert mail only: what is going on now and what to do about it. */
  advice?: () => string;
  active: boolean;
  alertAfterSec: number;
  down: string;
  up: string;
  detail: string;
}

const errText = (e: unknown, fallback: string): string => (e instanceof Error ? e.message : fallback);

export class Monitor {
  private readonly db: Database;
  private readonly log: (m: string) => void;

  constructor(private readonly o: MonitorOptions) {
    this.db = o.db;
    this.log = o.log ?? ((m) => console.log(`${new Date().toISOString()} ${m}`));
  }

  private openEvent(kind: string, subject: string): OpenEvent | null {
    return this.db.query<OpenEvent, [string, string]>("SELECT id, start_ts, alerted, detail FROM events WHERE kind = ? AND subject = ? AND end_ts IS NULL ORDER BY id DESC LIMIT 1").get(kind, subject);
  }

  /** With `throttle`, at most one mail per key per hour. */
  private async send(subject: string, text: string, throttle?: { key: string; now: number }): Promise<boolean> {
    if (throttle && throttle.now - Number(kvGet(this.db, `alert_last:${throttle.key}`) ?? 0) < ALERT_EVERY_SEC) return false;
    try {
      await this.o.mail({ subject, text });
      if (throttle) kvSet(this.db, `alert_last:${throttle.key}`, String(throttle.now));
      this.log(`mail sent: ${subject}`);
      return true;
    } catch (e) {
      this.log(`mail failed (${subject}): ${errText(e, "unknown")}`);
      return false;
    }
  }

  /** Runs one best-effort step: a failure is logged and the tick goes on. */
  private async attempt<T>(what: string, step: () => Promise<T>): Promise<T | null> {
    try {
      return await step();
    } catch (e) {
      this.log(`${what}: ${errText(e, "failed")}`);
      return null;
    }
  }

  private at(ts: number): string {
    return fmtLocal(this.o.timezone, ts);
  }

  /** Opens/closes a condition event. Alerts when it has been open `alertAfterSec`; recovery mail only if alerted. */
  private async condition(now: number, c: Condition): Promise<void> {
    const open = this.openEvent(c.kind, c.subject);
    if (c.active && !open) {
      this.db.run("INSERT INTO events (kind, subject, start_ts, detail) VALUES (?, ?, ?, ?)", [c.kind, c.subject, now, c.detail]);
    }
    const ev = this.openEvent(c.kind, c.subject);
    if (c.active && ev && !ev.alerted && now - ev.start_ts >= c.alertAfterSec) {
      const text = `${c.down}\nSince ${this.at(ev.start_ts)} (${fmtDuration((now - ev.start_ts) / 60)}).\n${c.detail}${c.advice ? `\n\n${c.advice()}` : ""}`;
      const ok = await this.send(`[homeserver] ${c.down}`, text, { key: `${c.kind}:${c.subject}`, now });
      if (ok) this.db.run("UPDATE events SET alerted = 1 WHERE id = ?", [ev.id]);
    }
    if (!c.active && open) {
      this.db.run("UPDATE events SET end_ts = ? WHERE id = ?", [now, open.id]);
      if (open.alerted) {
        await this.send(`[homeserver] ${c.up}`, `${c.up}\nProblem lasted ${fmtDuration((now - open.start_ts) / 60)} (from ${this.at(open.start_ts)} to ${this.at(now)}).`);
      }
    }
  }

  async tick(now: number): Promise<void> {
    const db = this.db;
    const last = Number(kvGet(db, "last_sample_ts") ?? 0);
    if (!kvGet(db, "first_sample_ts")) kvSet(db, "first_sample_ts", String(now));
    if (!kvGet(db, "last_weekly")) kvSet(db, "last_weekly", previousWeek(this.o.timezone, now).from); // first report: next slot
    const interval = last ? Math.max(1, Math.min(now - last, GAP_SEC)) : 60; // a longer gap is recorded as downtime instead

    const h = this.o.sources.host();
    if (last && now - last > GAP_SEC) await this.offline(last, now, h.bootTs);
    this.trackBoot(h.bootTs);
    db.run(
      `INSERT OR REPLACE INTO host_samples VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [now, interval, h.cpu, h.load1, h.memUsed, h.memTotal, h.cpuTemp, h.gpuUtil, h.gpuMemMb, h.gpuTemp, h.gpuPower, h.diskUsed, h.diskTotal, h.onAc, h.bootTs],
    );
    await this.containers(now);
    await this.memory(now, h);
    await this.diskAndPower(now, h);
    await this.attempt("plays", async () => {
      const plays = await this.o.sources.plays();
      const ins = db.prepare("INSERT INTO play_samples VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
      for (const p of plays) ins.run(now, p.user, p.device, p.client, p.kind, p.title, p.series, p.itemId, p.method, p.paused ? 1 : 0, interval / 60);
    });

    rollupHour(db, now);
    if (last && Math.floor(last / 3600) !== Math.floor(now / 3600)) rollupHour(db, last);
    kvSet(db, "last_sample_ts", String(now));

    if (now - Number(kvGet(db, "last_hourly") ?? 0) >= 3600) {
      kvSet(db, "last_hourly", String(now));
      await this.hourly(now);
    }
    await this.maybeWeekly(now);
  }

  /** No samples between `last` and `now`: the server (or homestats) was off. */
  private async offline(last: number, now: number, bootTs: number | null): Promise<void> {
    const rebooted = bootTs !== null && bootTs > last;
    const detail = rebooted ? "server rebooted" : "homestats was not running";
    const r = this.db.run("INSERT INTO events (kind, subject, start_ts, end_ts, detail) VALUES ('host_down', 'server', ?, ?, ?)", [last, now, detail]);
    if (now - last < this.o.downMinutes * 60) return;
    const gap = fmtDuration((now - last) / 60);
    const ok = await this.send(`[homeserver] Server was offline for ${gap}`, `No samples from ${this.at(last)} to ${this.at(now)} (${gap}): ${detail}.\nIt is back now.`);
    if (ok) this.db.run("UPDATE events SET alerted = 1 WHERE id = ?", [r.lastInsertRowid]);
  }

  private trackBoot(bootTs: number | null): void {
    if (bootTs === null) return;
    const lastBoot = Number(kvGet(this.db, "boot_ts") ?? 0);
    if (lastBoot && Math.abs(bootTs - lastBoot) > 5) {
      this.db.run("INSERT INTO events (kind, subject, start_ts, end_ts, detail) VALUES ('reboot', 'server', ?, ?, 'server rebooted')", [bootTs, bootTs]);
    }
    kvSet(this.db, "boot_ts", String(bootTs));
  }

  private async containers(now: number): Promise<void> {
    const db = this.db;
    const containers = await this.attempt("containers", () => this.o.sources.containers());
    if (!containers) return;
    const ins = db.prepare("INSERT OR REPLACE INTO container_samples VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
    for (const c of containers) ins.run(now, c.name, c.state, c.health, c.up ? 1 : 0, c.cpu, c.mem, c.rx, c.tx);
    for (const c of containers) {
      await this.condition(now, {
        kind: "service_down",
        subject: c.name,
        active: !c.up,
        alertAfterSec: this.o.downMinutes * 60,
        down: `${c.name} is down`,
        up: `${c.name} recovered`,
        detail: c.state !== "running" ? `state: ${c.state}` : `health check: ${c.health}`,
      });
    }
    for (const c of containers) await this.memoryTrouble(now, c);
    // A container removed from the project (e.g. `docker compose rm`) closes its incident quietly.
    const names = new Set(containers.map((c) => c.name));
    const open = db.query<{ id: number; subject: string }, []>("SELECT id, subject FROM events WHERE kind = 'service_down' AND end_ts IS NULL").all();
    for (const ev of open) if (!names.has(ev.subject)) db.run("UPDATE events SET end_ts = ? WHERE id = ?", [now, ev.id]);
  }

  /** A kill or a crash is over the moment it is seen: recorded as an incident of no length and mailed at once (hourly at most). */
  private async memoryTrouble(now: number, c: ContainerSample): Promise<void> {
    const cap = c.memLimit ? `Its memory limit is ${(c.memLimit / 2 ** 20).toFixed(0)} MB.` : "It has no memory limit.";
    const happened = async (kind: string, what: string, detail: string): Promise<void> => {
      const r = this.db.run("INSERT INTO events (kind, subject, start_ts, end_ts, detail) VALUES (?, ?, ?, ?, ?)", [kind, c.name, now, now, detail]);
      const ok = await this.send(`[homeserver] ${c.name} ${what}`, `${c.name} ${what} at ${this.at(now)}.\n${detail}\n\n${nowAndNext(c)}`, { key: `${kind}:${c.name}`, now });
      if (ok) this.db.run("UPDATE events SET alerted = 1 WHERE id = ?", [r.lastInsertRowid]);
    };
    if (c.oomKills > 0) await happened("oom_kill", "ran out of memory", `The kernel killed ${c.oomKills === 1 ? "a process" : `${c.oomKills} processes`} in it. ${cap}`);
    if (c.restarts > 0) await happened("restart", "crashed and was restarted", `Docker restarted it ${c.restarts === 1 ? "once" : `${c.restarts} times`} in the last minute; a crash that follows a kill above was the memory limit. ${cap}`);
  }

  /** The whole machine: what programs could still get, as the kernel estimates it (MemAvailable). */
  private async memory(now: number, h: HostSample): Promise<void> {
    if (h.memUsed === null || !h.memTotal) return;
    const freePct = ((h.memTotal - h.memUsed) / h.memTotal) * 100;
    const limit = this.o.memFreePct + (this.openEvent("mem_low", "memory") ? 2 : 0); // 2-point hysteresis
    await this.condition(now, {
      kind: "mem_low",
      subject: "memory",
      active: freePct < limit,
      alertAfterSec: 300,
      down: `Memory almost full: ${freePct.toFixed(1)}% available`,
      up: `Memory OK again: ${freePct.toFixed(1)}% available`,
      detail: `${((h.memTotal - h.memUsed) / 2 ** 30).toFixed(1)} GB available of ${(h.memTotal / 2 ** 30).toFixed(1)} GB.`,
      advice: () => {
        const top = this.db.query<{ name: string; mem: number }, [number]>("SELECT name, mem FROM container_samples WHERE ts = ? AND mem IS NOT NULL ORDER BY mem DESC LIMIT 5").all(now);
        return [
          `Using the most now: ${top.map((c) => `${c.name} ${mb(c.mem)}`).join(", ") || "no service reported"}.`,
          "",
          "What to do",
          "- A service far above its usual: restart it with  docker compose restart <name>  (in media-stack).",
          "- None stands out: the memory is going to programs outside the stack. On the machine:",
          "    ps -eo rss,comm --sort=-rss | head -15",
          "- Nothing done: earlyoom ends the largest program before the machine freezes.",
        ].join("\n");
      },
    });
  }

  private async diskAndPower(now: number, h: HostSample): Promise<void> {
    if (h.diskUsed !== null && h.diskTotal) {
      const freePct = ((h.diskTotal - h.diskUsed) / h.diskTotal) * 100;
      const limit = this.o.diskFreePct + (this.openEvent("disk_low", "data") ? 2 : 0); // 2-point hysteresis
      await this.condition(now, {
        kind: "disk_low",
        subject: "data",
        active: freePct < limit,
        alertAfterSec: 0,
        down: `Disk almost full: ${freePct.toFixed(1)}% free`,
        up: `Disk space OK again: ${freePct.toFixed(1)}% free`,
        detail: `${((h.diskTotal - h.diskUsed) / 1e9).toFixed(1)} GB free of ${(h.diskTotal / 1e9).toFixed(0)} GB.`,
      });
    }
    if (h.onAc !== null) {
      await this.condition(now, {
        kind: "on_battery",
        subject: "power",
        active: h.onAc === 0,
        alertAfterSec: 120,
        down: "Server is running on battery (power cut?)",
        up: "Server is back on mains power",
        detail: "The laptop's mains adapter reports offline.",
      });
    }
  }

  private async hourly(now: number): Promise<void> {
    const db = this.db;
    await this.attempt("library adds", async () => {
      const adds = await this.o.sources.recentAdds();
      const ins = db.prepare("INSERT OR IGNORE INTO library_adds VALUES (?, ?, ?, ?, ?)");
      for (const a of adds) ins.run(a.itemId, a.ts, a.kind, a.title, a.series);
    });
    await this.attempt("requests", async () => {
      for (const r of await this.o.sources.requests()) {
        db.run(
          `INSERT INTO requests (id, ts, kind, title, status) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET status = excluded.status, title = CASE WHEN excluded.title != '' THEN excluded.title ELSE requests.title END`,
          [r.id, r.ts, r.kind, r.title, r.status],
        );
      }
    });
    await this.attempt("dir sizes", async () => {
      const ins = db.prepare("INSERT OR REPLACE INTO dir_sizes VALUES (?, ?, ?, ?)");
      for (const d of await this.o.sources.dirSizes()) ins.run(now, d.name, d.bytes, d.files);
    });
    prune(db, now);
  }

  /** Sends last week's report on the first tick at/after the weekly slot (catches up after downtime); a failed send is retried hourly. */
  private async maybeWeekly(now: number): Promise<void> {
    const tz = this.o.timezone;
    const week = previousWeek(tz, now);
    if (kvGet(this.db, "last_weekly") === week.from) return;
    const slot = localToUtc(tz, parseDay(addDays(week.to, this.o.weekly.weekday)), this.o.weekly.hour); // week.to is last Sunday
    if (now < slot || now < Number(kvGet(this.db, "weekly_retry_at") ?? 0)) return;
    try {
      await this.sendReport(week.from, week.to, now, "Weekly");
      kvSet(this.db, "last_weekly", week.from);
    } catch (e) {
      kvSet(this.db, "weekly_retry_at", String(now + WEEKLY_RETRY_SEC));
      this.log(`weekly report failed, next try in ${WEEKLY_RETRY_SEC / 60} min: ${errText(e, "unknown")}`);
    }
  }

  async sendReport(from: string, to: string, now: number, label: string): Promise<void> {
    const tz = this.o.timezone;
    const r = buildReport(this.db, { tz, from, to, now });
    if (!r.range.hasData) {
      this.log(`report skipped, no data: ${from}..${to}`);
      return;
    }
    const { start, end } = dayRange(tz, from, to);
    try {
      r.files = await this.o.sources.files(start, end);
    } catch (e) {
      this.log(`files summary failed: ${errText(e, "unknown")}`);
    }
    await this.o.mail({ subject: `[homeserver] ${label} report ${r.range.label}`, text: renderText(r), html: renderHtml(r) });
    this.log(`report sent: ${from}..${to}`);
  }
}
