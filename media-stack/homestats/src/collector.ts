/**
 * One tick per minute: store samples, track incidents (down, out of memory, disk, power). One slow pass per hour: library additions,
 * titles added to Sonarr/Radarr, folder sizes, pruning.
 */
import type { Database } from "bun:sqlite";
import type { ContainerSample } from "./collect/docker.js";
import type { DirSize } from "./collect/dirs.js";
import type { HostSample } from "./collect/host.js";
import type { LibraryAdd, MediaRequest, Play } from "./collect/media.js";
import { kvGet, kvSet, prune, rollupHour } from "./db.js";

export interface Sources {
  host: () => HostSample;
  containers: () => Promise<ContainerSample[]>;
  plays: () => Promise<Play[]>;
  recentAdds: () => Promise<LibraryAdd[]>;
  requests: () => Promise<MediaRequest[]>;
  dirSizes: () => Promise<DirSize[]>;
}

export interface MonitorOptions {
  db: Database;
  sources: Sources;
  diskFreePct: number;
  memFreePct: number;
  log?: (msg: string) => void;
}

/** A gap longer than this between samples means the server (or homestats) was not running. */
const GAP_SEC = 180;
/** A problem that is either present or not on each tick. */
interface Condition {
  kind: string;
  subject: string;
  active: boolean;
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

  private openEvent(kind: string, subject: string): { id: number } | null {
    return this.db.query<{ id: number }, [string, string]>("SELECT id FROM events WHERE kind = ? AND subject = ? AND end_ts IS NULL ORDER BY id DESC LIMIT 1").get(kind, subject);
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

  /** Opens/closes a condition event. */
  private condition(now: number, c: Condition): void {
    const open = this.openEvent(c.kind, c.subject);
    if (c.active && !open) this.db.run("INSERT INTO events (kind, subject, start_ts, detail) VALUES (?, ?, ?, ?)", [c.kind, c.subject, now, c.detail]);
    if (!c.active && open) this.db.run("UPDATE events SET end_ts = ? WHERE id = ?", [now, open.id]);
  }

  async tick(now: number): Promise<void> {
    const db = this.db;
    const last = Number(kvGet(db, "last_sample_ts") ?? 0);
    if (!kvGet(db, "first_sample_ts")) kvSet(db, "first_sample_ts", String(now));
    const interval = last ? Math.max(1, Math.min(now - last, GAP_SEC)) : 60; // a longer gap is recorded as downtime instead

    const h = this.o.sources.host();
    if (last && now - last > GAP_SEC) this.offline(last, now, h.bootTs);
    this.trackBoot(h.bootTs);
    db.run(
      `INSERT OR REPLACE INTO host_samples VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [now, interval, h.cpu, h.load1, h.memUsed, h.memTotal, h.cpuTemp, h.gpuUtil, h.gpuMemMb, h.gpuTemp, h.gpuPower, h.diskUsed, h.diskTotal, h.onAc, h.bootTs],
    );
    await this.containers(now);
    this.memory(now, h);
    this.diskAndPower(now, h);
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
  }

  /** No samples between `last` and `now`: the server (or homestats) was off. */
  private offline(last: number, now: number, bootTs: number | null): void {
    const detail = bootTs !== null && bootTs > last ? "server rebooted" : "homestats was not running";
    this.db.run("INSERT INTO events (kind, subject, start_ts, end_ts, detail) VALUES ('host_down', 'server', ?, ?, ?)", [last, now, detail]);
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
      this.condition(now, {
        kind: "service_down",
        subject: c.name,
        active: !c.up,
        detail: c.state !== "running" ? `state: ${c.state}` : `health check: ${c.health}`,
      });
    }
    for (const c of containers) this.memoryTrouble(now, c);
    // A container removed from the project (e.g. `docker compose rm`) closes its incident quietly.
    const names = new Set(containers.map((c) => c.name));
    const open = db.query<{ id: number; subject: string }, []>("SELECT id, subject FROM events WHERE kind = 'service_down' AND end_ts IS NULL").all();
    for (const ev of open) if (!names.has(ev.subject)) db.run("UPDATE events SET end_ts = ? WHERE id = ?", [now, ev.id]);
  }

  /** A kill or a crash is over the moment it is seen: recorded as an incident of no length. */
  private memoryTrouble(now: number, c: ContainerSample): void {
    const cap = c.memLimit ? `Its memory limit is ${(c.memLimit / 2 ** 20).toFixed(0)} MB.` : "It has no memory limit.";
    const happened = (kind: string, detail: string): void => {
      this.db.run("INSERT INTO events (kind, subject, start_ts, end_ts, detail) VALUES (?, ?, ?, ?, ?)", [kind, c.name, now, now, detail]);
    };
    if (c.oomKills > 0) happened("oom_kill", `The kernel killed ${c.oomKills === 1 ? "a process" : `${c.oomKills} processes`} in it. ${cap}`);
    if (c.restarts > 0) happened("restart", `Docker restarted it ${c.restarts === 1 ? "once" : `${c.restarts} times`} in the last minute; a crash that follows a kill above was the memory limit. ${cap}`);
  }

  /** The whole machine: what programs could still get, as the kernel estimates it (MemAvailable). */
  private memory(now: number, h: HostSample): void {
    if (h.memUsed === null || !h.memTotal) return;
    const freePct = ((h.memTotal - h.memUsed) / h.memTotal) * 100;
    const limit = this.o.memFreePct + (this.openEvent("mem_low", "memory") ? 2 : 0); // 2-point hysteresis
    this.condition(now, {
      kind: "mem_low",
      subject: "memory",
      active: freePct < limit,
      detail: `${((h.memTotal - h.memUsed) / 2 ** 30).toFixed(1)} GB available of ${(h.memTotal / 2 ** 30).toFixed(1)} GB.`,
    });
  }

  private diskAndPower(now: number, h: HostSample): void {
    if (h.diskUsed !== null && h.diskTotal) {
      const freePct = ((h.diskTotal - h.diskUsed) / h.diskTotal) * 100;
      const limit = this.o.diskFreePct + (this.openEvent("disk_low", "data") ? 2 : 0); // 2-point hysteresis
      this.condition(now, {
        kind: "disk_low",
        subject: "data",
        active: freePct < limit,
        detail: `${((h.diskTotal - h.diskUsed) / 1e9).toFixed(1)} GB free of ${(h.diskTotal / 1e9).toFixed(0)} GB.`,
      });
    }
    if (h.onAc !== null) {
      this.condition(now, {
        kind: "on_battery",
        subject: "power",
        active: h.onAc === 0,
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
}
