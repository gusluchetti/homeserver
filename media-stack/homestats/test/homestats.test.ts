import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { DockerCollector, isUp, parseHealth, type ContainerSample } from "../src/collect/docker.js";
import { cpuPercent, parseMeminfo, parseNvidiaSmi, parseProcStat, type HostSample } from "../src/collect/host.js";
import { MediaCollector, parseSessions, type Play } from "../src/collect/media.js";
import { books, shareUsage } from "../src/collect/files.js";
import { Monitor, type Sources } from "../src/collector.js";
import { openDb } from "../src/db.js";
import type { Mail } from "../src/mail.js";
import { renderHtml, renderText } from "../src/render.js";
import { buildReport } from "../src/report.js";
import { createHandler } from "../src/server.js";
import { dayRange, localToUtc, previousWeek } from "../src/time.js";

const TZ = "America/Sao_Paulo";

describe("time", () => {
  test("local day ranges in São Paulo (UTC-3)", () => {
    const { start, end } = dayRange(TZ, "2026-12-01");
    expect(new Date(start * 1000).toISOString()).toBe("2026-12-01T03:00:00.000Z");
    expect(end - start).toBe(86400);
    expect(localToUtc(TZ, { y: 2026, m: 12, d: 7 }, 8)).toBe(Date.parse("2026-12-07T11:00:00Z") / 1000);
  });
  test("previous week is Monday..Sunday", () => {
    // Wednesday 2026-12-02
    expect(previousWeek(TZ, Date.parse("2026-12-02T15:00:00Z") / 1000)).toEqual({ from: "2026-11-23", to: "2026-11-29" });
    // Monday 2026-12-07 09:00 local
    expect(previousWeek(TZ, Date.parse("2026-12-07T12:00:00Z") / 1000)).toEqual({ from: "2026-11-30", to: "2026-12-06" });
  });
  test("rejects bad dates", () => {
    expect(() => dayRange(TZ, "2026-02-30")).toThrow("invalid date");
    expect(() => dayRange(TZ, "yesterday")).toThrow("invalid date");
  });
});

describe("host parsing", () => {
  test("proc stat, cpu %, meminfo, nvidia-smi", () => {
    const a = parseProcStat("cpu  100 0 100 800 0 0 0 0 0 0\ncpu0 1 1 1 1\nbtime 1764600000\n");
    const b = parseProcStat("cpu  150 0 150 900 0 0 0 0 0 0\n");
    expect(a.bootTs).toBe(1764600000);
    expect(cpuPercent(a.cpu, b.cpu)).toBe(50);
    expect(cpuPercent(null, b.cpu)).toBeNull();
    expect(parseMeminfo("MemTotal:       16000 kB\nMemFree: 1 kB\nMemAvailable:    4000 kB\n")).toEqual({ used: 12000 * 1024, total: 16000 * 1024 });
    expect(parseNvidiaSmi("7, 512, 61, 10.57\n")).toEqual({ gpuUtil: 7, gpuMemMb: 512, gpuTemp: 61, gpuPower: 10.57 });
    expect(parseNvidiaSmi("[N/A], 1, 2, 3")).toBeNull();
    expect(parseNvidiaSmi("5, 100, 50, [N/A]")?.gpuPower).toBeNull();
  });
});

describe("docker", () => {
  test("health parsing", () => {
    expect(parseHealth("Up 3 minutes (healthy)")).toBe("healthy");
    expect(parseHealth("Up 1 second (health: starting)")).toBe("starting");
    expect(parseHealth("Up 2 hours")).toBeNull();
    expect(isUp("running", "unhealthy")).toBe(false);
    expect(isUp("running", "starting")).toBe(true);
    expect(isUp("exited", null)).toBe(false);
  });
  test("cpu and network from deltas between samples", async () => {
    let n = 0;
    const f = (async (input: string | URL | Request) => {
      const u = String(input);
      if (u.includes("/containers/json")) {
        expect(decodeURIComponent(u)).toContain('com.docker.compose.project=media');
        return Response.json([
          { Id: "a", Names: ["/jellyfin"], State: "running", Status: "Up 1 hour (healthy)" },
          { Id: "b", Names: ["/bazarr"], State: "exited", Status: "Exited (0) 1 hour ago" },
        ]);
      }
      if (u.endsWith("/json")) return Response.json({ RestartCount: 0, HostConfig: { Memory: 0 } });
      n += 1;
      return Response.json({
        cpu_stats: { cpu_usage: { total_usage: n * 1000 }, system_cpu_usage: n * 10000 },
        memory_stats: { usage: 300e6, stats: { inactive_file: 100e6 } },
        networks: { eth0: { rx_bytes: n * 500, tx_bytes: n * 50 } },
      });
    }) as any;
    const d = new DockerCollector("http://proxy:2375", "media", f);
    const first = await d.sample();
    expect(first.find((c) => c.name === "jellyfin")).toMatchObject({ up: true, cpu: null, mem: 200e6, rx: null });
    expect(first.find((c) => c.name === "bazarr")).toMatchObject({ up: false, state: "exited" });
    const second = await d.sample();
    expect(second.find((c) => c.name === "jellyfin")).toMatchObject({ cpu: 10, rx: 500, tx: 50 });
  });

  test("out-of-memory kills and restarts are counted from the previous sample; a restart empties the kill counter", async () => {
    const seen = [
      { failcnt: 0, RestartCount: 0 },
      { failcnt: 2, RestartCount: 0 }, // two kills, container survived
      { failcnt: 2, RestartCount: 0 }, // nothing new
      { failcnt: 1, RestartCount: 1 }, // main process killed, restarted, one more kill since
    ];
    let n = -1;
    const f = (async (input: string | URL | Request) => {
      const u = String(input);
      if (u.includes("/containers/json")) {
        n += 1;
        return Response.json([{ Id: "a", Names: ["/sonarr"], State: "running", Status: "Up 1 hour (healthy)" }]);
      }
      if (u.endsWith("/containers/a/json")) return Response.json({ RestartCount: seen[n]?.RestartCount, HostConfig: { Memory: 1024 * 2 ** 20 } });
      return Response.json({ cpu_stats: { cpu_usage: { total_usage: n }, system_cpu_usage: n * 10 }, memory_stats: { usage: 1e6, failcnt: seen[n]?.failcnt } });
    }) as any;
    const d = new DockerCollector("http://proxy:2375", "media", f);
    const got: [number, number][] = [];
    for (const _ of seen) {
      const [c] = await d.sample();
      expect(c?.memLimit).toBe(1024 * 2 ** 20);
      got.push([c?.oomKills ?? -1, c?.restarts ?? -1]);
    }
    expect(got).toEqual([[0, 0], [2, 0], [0, 0], [1, 1]]);
  });
});

describe("jellyfin sessions", () => {
  test("plays with method", () => {
    const plays = parseSessions([
      { UserName: "temakii", DeviceName: "TV", Client: "Android TV", PlayState: { PlayMethod: "Transcode", IsPaused: false }, TranscodingInfo: { HardwareAccelerationType: "nvenc" }, NowPlayingItem: { Id: "e1", Type: "Episode", Name: "Ep", SeriesName: "Frieren", ParentIndexNumber: 1, IndexNumber: 3 } },
      { UserName: "temakii", DeviceName: "PC", Client: "Web", PlayState: { PlayMethod: "DirectPlay", IsPaused: true }, NowPlayingItem: { Id: "m1", Type: "Movie", Name: "Perfect Days" } },
      { UserName: "idle", DeviceName: "Phone" },
    ]);
    expect(plays).toHaveLength(2);
    expect(plays[0]).toMatchObject({ title: "Frieren S01E03", series: "Frieren", method: "transcode-hw", paused: false });
    expect(plays[1]).toMatchObject({ title: "Perfect Days", series: null, method: "direct", paused: true });
  });
});

// ---- monitor + report ------------------------------------------------------------------------

const host = (over: Partial<HostSample> = {}): HostSample => ({
  cpu: 20, load1: 1, memUsed: 8e9, memTotal: 16e9, cpuTemp: 60, gpuUtil: 5, gpuMemMb: 100, gpuTemp: 50, gpuPower: 10,
  diskUsed: 275e9, diskTotal: 428e9, onAc: 1, bootTs: 1764600000, ...over,
});
const ctr = (name: string, up = true, over: Partial<ContainerSample> = {}): ContainerSample => ({
  name, state: "running", health: up ? "healthy" : "unhealthy", up, cpu: 2, mem: 500e6, rx: 1e6, tx: 2e6, memLimit: 1024 * 2 ** 20, oomKills: 0, restarts: 0, ...over,
});

function harness() {
  const db = openDb(":memory:");
  const sent: Mail[] = [];
  const state = { host: host(), containers: [ctr("jellyfin"), ctr("sonarr"), ctr("qbittorrent", true, { rx: 100e6 })], plays: [] as Play[] };
  const sources: Sources = {
    host: () => state.host,
    containers: async () => state.containers,
    plays: async () => state.plays,
    recentAdds: async () => [
      { itemId: "m1", ts: Date.parse("2026-12-01T20:00:00Z") / 1000, kind: "Movie", title: "Perfect Days", series: null },
      { itemId: "e1", ts: Date.parse("2026-12-01T21:00:00Z") / 1000, kind: "Episode", title: "S01E01 Pilot", series: "Pluribus" },
    ],
    requests: async () => [{ id: 1, ts: Date.parse("2026-12-01T19:00:00Z") / 1000, kind: "movie", title: "Perfect Days", status: "completed" }],
    dirSizes: async () => [{ name: "tv", bytes: 100e9, files: 10 }],
    files: async () => ({ books: { total: 3, added: ["Dune"] }, share: { gb: 12.5, folders: [{ name: "data", gb: 12 }, { name: "appdata", gb: 0.5 }] } }),
  };
  const m = new Monitor({ db, sources, mail: async (x) => void sent.push(x), timezone: TZ, downMinutes: 10, diskFreePct: 10, memFreePct: 10, weekly: { weekday: 1, hour: 8 }, log: () => {} });
  return { db, sent, state, m, sources };
}

const T0 = Date.parse("2026-12-01T12:00:00Z") / 1000; // Tuesday 09:00 local

describe("monitor", () => {
  test("service down: one alert after 10 minutes, one recovery", async () => {
    const { m, sent, state } = harness();
    await m.tick(T0);
    state.containers = [ctr("jellyfin", false), ctr("sonarr"), ctr("qbittorrent")];
    for (let i = 1; i <= 15; i++) await m.tick(T0 + i * 60);
    expect(sent.map((s) => s.subject)).toEqual(["[homeserver] jellyfin is down"]);
    state.containers = [ctr("jellyfin"), ctr("sonarr"), ctr("qbittorrent")];
    await m.tick(T0 + 16 * 60);
    expect(sent.map((s) => s.subject)).toEqual(["[homeserver] jellyfin is down", "[homeserver] jellyfin recovered"]);
  });

  test("short blip is recorded but not emailed", async () => {
    const { m, sent, state, db } = harness();
    await m.tick(T0);
    state.containers = [ctr("jellyfin", false)];
    await m.tick(T0 + 60);
    state.containers = [ctr("jellyfin")];
    await m.tick(T0 + 120);
    expect(sent).toHaveLength(0);
    expect(db.query("SELECT COUNT(*) AS n FROM events WHERE kind = 'service_down'").get()).toEqual({ n: 1 });
  });

  test("server offline gap and reboot are reported", async () => {
    const { m, sent, state, db } = harness();
    await m.tick(T0);
    state.host = host({ bootTs: T0 + 1500 });
    await m.tick(T0 + 1800);
    expect(sent[0]?.subject).toBe("[homeserver] Server was offline for 30 min");
    expect(sent[0]?.text).toContain("server rebooted");
    expect((db.query("SELECT COUNT(*) AS n FROM events WHERE kind = 'reboot'").get() as any).n).toBe(1);
  });

  test("disk low and battery alerts", async () => {
    const { m, sent, state } = harness();
    state.host = host({ diskUsed: 400e9, diskTotal: 428e9 });
    await m.tick(T0);
    expect(sent[0]?.subject).toContain("Disk almost full");
    state.host = host({ onAc: 0 });
    await m.tick(T0 + 60);
    expect(sent.at(-1)?.subject).toBe("[homeserver] Disk space OK again: 35.7% free");
    await m.tick(T0 + 120);
    await m.tick(T0 + 180);
    expect(sent.at(-1)?.subject).toContain("running on battery");
  });

  test("memory almost full: alert after five minutes, recovery above the margin", async () => {
    const { m, sent, state } = harness();
    state.host = host({ memUsed: 14.8e9 }); // 7.5 % available
    for (let i = 0; i <= 4; i++) await m.tick(T0 + i * 60);
    expect(sent).toHaveLength(0);
    await m.tick(T0 + 5 * 60);
    expect(sent[0]?.subject).toBe("[homeserver] Memory almost full: 7.5% available");
    expect(sent[0]?.text).toMatch(/Using the most now: \w+ 477 MB/);
    expect(sent[0]?.text).toContain("ps -eo rss,comm --sort=-rss");
    state.host = host({ memUsed: 14.2e9 }); // 11.25 %: inside the 2-point margin, still open
    await m.tick(T0 + 6 * 60);
    expect(sent).toHaveLength(1);
    state.host = host();
    await m.tick(T0 + 7 * 60);
    expect(sent.at(-1)?.subject).toBe("[homeserver] Memory OK again: 50.0% available");
  });

  test("a service that runs out of memory or crashes is mailed at once, hourly at most, and listed in the report", async () => {
    const { m, sent, state, db } = harness();
    await m.tick(T0);
    state.containers = [ctr("jellyfin"), ctr("sonarr", true, { oomKills: 2 })];
    await m.tick(T0 + 60);
    expect(sent[0]?.subject).toBe("[homeserver] sonarr ran out of memory");
    expect(sent[0]?.text).toContain("killed 2 processes");
    expect(sent[0]?.text).toContain("limit is 1024 MB");
    expect(sent[0]?.text).toContain("Now: running (healthy), using 477 MB of 1024 MB.");
    expect(sent[0]?.text).toContain("docker logs --tail 100 sonarr");
    expect(sent[0]?.text).toContain("docker compose up -d sonarr");
    state.containers = [ctr("jellyfin"), ctr("sonarr", true, { oomKills: 1, restarts: 1 })];
    await m.tick(T0 + 120);
    expect(sent.map((s) => s.subject)).toEqual(["[homeserver] sonarr ran out of memory", "[homeserver] sonarr crashed and was restarted"]);
    expect(db.query("SELECT kind, alerted FROM events WHERE subject = 'sonarr' ORDER BY id").all()).toEqual([
      { kind: "oom_kill", alerted: 1 },
      { kind: "oom_kill", alerted: 0 }, // within the hour: recorded, not mailed again
      { kind: "restart", alerted: 1 },
    ]);
    state.containers = [ctr("jellyfin"), ctr("sonarr")];
    await m.tick(T0 + 180);
    expect(sent).toHaveLength(2);
    const text = renderText(buildReport(db, { tz: TZ, from: "2026-12-01", to: "2026-12-01", now: T0 + 240 }));
    expect(text).toContain("sonarr out of memory: ");
    expect(text).toContain("sonarr crashed, restarted: ");
    expect(text).not.toContain("(0 min)");
  });

  test("weekly report goes out once, at Monday 08:00 local, not for the install week", async () => {
    const { m, sent } = harness();
    await m.tick(T0); // installed Tuesday: last week is skipped
    expect(sent).toHaveLength(0);
    const mon0759 = Date.parse("2026-12-07T10:59:00Z") / 1000;
    await m.tick(mon0759);
    expect(sent.filter((s) => s.subject.includes("Weekly"))).toHaveLength(0);
    await m.tick(mon0759 + 60);
    await m.tick(mon0759 + 120);
    const weekly = sent.filter((s) => s.subject.includes("Weekly"));
    expect(weekly).toHaveLength(1);
    expect(weekly[0]?.subject).toBe("[homeserver] Weekly report 2026-11-30 to 2026-12-06");
    expect(weekly[0]?.html).toContain("home server");
  });

  test("a weekly report that fails to send is retried hourly, not every minute", async () => {
    const db = openDb(":memory:");
    const base = harness();
    let tries = 0;
    let failing = true;
    const sent: Mail[] = [];
    const mail = async (x: Mail) => {
      if (!x.subject.includes("Weekly")) return;
      tries++;
      if (failing) throw new Error("resend down");
      sent.push(x);
    };
    const sources: Sources = { ...base.sources, files: async () => ({ books: { total: 0, added: [] }, share: { gb: 0, folders: [] } }) };
    const m = new Monitor({ db, sources, mail, timezone: TZ, downMinutes: 10, diskFreePct: 10, memFreePct: 10, weekly: { weekday: 1, hour: 8 }, log: () => {} });
    const sun = Date.parse("2026-12-06T15:00:00Z") / 1000;
    for (let i = 0; i < 3; i++) await m.tick(sun + i * 60); // data in the week being reported
    const mon0800 = Date.parse("2026-12-07T11:00:00Z") / 1000;
    for (let i = 0; i < 30; i++) await m.tick(mon0800 + i * 60);
    expect(tries).toBe(1);
    failing = false;
    await m.tick(mon0800 + 3600);
    expect(tries).toBe(2);
    expect(sent).toHaveLength(1);
    await m.tick(mon0800 + 3660);
    expect(tries).toBe(2);
  });

  test("a gap of up to three minutes still counts fully as uptime", async () => {
    const { m, db } = harness();
    await m.tick(T0);
    await m.tick(T0 + 170);
    expect(db.query("SELECT interval_s FROM host_samples WHERE ts = ?").get(T0 + 170)).toEqual({ interval_s: 170 });
  });
});

describe("report", () => {
  test("aggregates a day of samples", async () => {
    const { m, state, db } = harness();
    const start = dayRange(TZ, "2026-12-01").start;
    state.plays = [{ user: "temakii", device: "TV", client: "Android TV", kind: "Episode", title: "Pluribus S01E01", series: "Pluribus", itemId: "e1", method: "transcode-hw", paused: false }];
    for (let i = 0; i < 120; i++) await m.tick(start + i * 60); // 2 h of samples, all playing
    state.plays = [];
    state.containers = [ctr("jellyfin", false), ctr("sonarr"), ctr("qbittorrent", true, { rx: 100e6 })];
    for (let i = 120; i < 140; i++) await m.tick(start + i * 60);
    const r = buildReport(db, { tz: TZ, from: "2026-12-01", to: "2026-12-01", now: start + 140 * 60 });
    expect(r.host.uptimePct).toBe(100);
    expect(r.host.cpu.avg).toBe(20);
    expect(r.watching.hours).toBe(2);
    expect(r.watching.top[0]).toMatchObject({ title: "Pluribus", hours: 2 });
    expect(r.watching.methods.transcodeHw).toBe(2);
    expect(r.services.find((s) => s.name === "jellyfin")?.uptimePct).toBeCloseTo(85.7, 1);
    expect(r.incidents.some((i) => i.kind === "service_down" && i.subject === "jellyfin" && i.end === null)).toBe(true);
    expect(r.library.movies).toEqual(["Perfect Days"]);
    expect(r.library.shows).toEqual([{ series: "Pluribus", episodes: 1 }]);
    expect(r.library.requests[0]?.title).toBe("Perfect Days");
    expect(r.library.downloadedGb).toBeGreaterThan(1);
    expect(renderText(r)).toContain("2 h watched");
  });

  test("html escapes untrusted titles", async () => {
    const { m, state, db } = harness();
    state.plays = [{ user: "u", device: "d", client: "c", kind: "Movie", title: "<script>x</script>", series: null, itemId: "x", method: "direct", paused: false }];
    await m.tick(T0);
    await m.tick(T0 + 60);
    const html = renderHtml(buildReport(db, { tz: TZ, from: "2026-12-01", to: "2026-12-01", now: T0 + 120 }));
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
  });
});

describe("api: Docker unreachable", () => {
  test("old container rows are flagged stale while the host sample is fresh", async () => {
    const db = openDb(":memory:");
    const t = Math.floor(Date.now() / 1000);
    db.run("INSERT INTO host_samples (ts, interval_s, cpu) VALUES (?, 60, 10)", [t]);
    db.run("INSERT INTO container_samples (ts, name, state, up) VALUES (?, 'jellyfin', 'running', 1)", [t - 3600]);
    const now = await createHandler(db, TZ, "t".repeat(40))(new Request("http://x/api/now", { headers: { Authorization: `Bearer ${"t".repeat(40)}` } })).json();
    expect(now).toMatchObject({ stale: false, containersStale: true });
  });
});

describe("report edge cases", () => {
  test("busiest hour is n/a, never (null%), when no CPU was sampled", () => {
    const db = openDb(":memory:");
    const { start } = dayRange(TZ, "2026-12-01");
    db.run("INSERT INTO host_hourly (hour, samples, minutes) VALUES (?, 60, 60)", [start + 3600]);
    const r = buildReport(db, { tz: TZ, from: "2026-12-01", to: "2026-12-01", now: start + 86400 });
    expect(r.host.cpu.busiestHour).toBeNull();
    expect(renderText(r)).not.toContain("null%");
  });
  test("a database with the old requested_by column is migrated", () => {
    const path = `${import.meta.dir}/.migrate-${process.pid}.db`;
    const old = new Database(path, { create: true });
    old.exec("CREATE TABLE requests (id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, status TEXT, requested_by TEXT); INSERT INTO requests VALUES (1, 1, 'movie', 'Dune', 'completed', '');");
    old.close();
    const db = openDb(path);
    expect(db.query("SELECT * FROM requests").get()).toEqual({ id: 1, ts: 1, kind: "movie", title: "Dune", status: "completed" });
    db.close();
    for (const f of [path, `${path}-wal`, `${path}-shm`]) rmSync(f, { force: true });
  });
});

describe("api", () => {
  test("requires the token and validates dates", async () => {
    const { m, db } = harness();
    await m.tick(T0);
    const token = "t".repeat(40);
    const h = createHandler(db, TZ, token);
    expect(h(new Request("http://x/healthz")).status).toBe(200);
    expect(h(new Request("http://x/api/now")).status).toBe(401);
    expect(h(new Request("http://x/api/now", { headers: { Authorization: "Bearer wrong" } })).status).toBe(401);
    const auth = { headers: { Authorization: `Bearer ${token}` } };
    const now = await h(new Request("http://x/api/now", auth)).json();
    expect(now.containers).toHaveLength(3);
    expect(now.containersStale).toBe(false);
    const bad = h(new Request("http://x/api/report?date=2026-13-01", auth));
    expect(bad.status).toBe(400);
    const rep = await h(new Request("http://x/api/report?date=2026-12-01", auth)).json();
    expect(rep.text).toContain("Home server report");
    const disk = await h(new Request("http://x/api/disk", auth)).json();
    expect(disk.folders[0]).toMatchObject({ name: "tv", gb: 100 });
  });
});

describe("files", () => {
  test("books added in range and share usage per folder", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, linkSync, rmSync } = await import("node:fs");
    const { join } = await import("node:path");
    const root = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "homestats-"));
    try {
      mkdirSync(join(root, "data/media/books/Herbert"), { recursive: true });
      mkdirSync(join(root, "data/torrents"), { recursive: true });
      mkdirSync(join(root, "docs"));
      writeFileSync(join(root, "data/media/books/Herbert/Dune.epub"), "x".repeat(10000));
      writeFileSync(join(root, "data/media/books/cover.jpg"), "x");
      linkSync(join(root, "data/media/books/Herbert/Dune.epub"), join(root, "data/torrents/Dune.epub"));
      writeFileSync(join(root, "docs/a.txt"), "x".repeat(20000));
      writeFileSync(join(root, "loose.txt"), "x");
      const now = Date.now() / 1000;
      const b = await books(join(root, "data/media/books"), now - 60, now + 60);
      expect(b).toEqual({ total: 1, added: ["Dune"] });
      expect((await books(join(root, "data/media/books"), now - 120, now - 60))?.added).toEqual([]);
      expect(await books(join(root, "nope"), 0, now)).toBeNull();
      const s = await shareUsage(root);
      expect(s?.folders.map((f) => f.name).sort()).toEqual(["(files)", "data", "docs"]);
      const blocks = (await import("node:fs")).statSync(join(root, "data/media/books/Herbert/Dune.epub")).blocks * 512;
      const cover = (await import("node:fs")).statSync(join(root, "data/media/books/cover.jpg")).blocks * 512;
      expect(s?.folders.find((f) => f.name === "data")?.gb).toBe(Math.round((blocks + cover) / 1e8) / 10);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("weekly email includes books and share", async () => {
    const { m, sent } = harness();
    await m.tick(T0);
    await m.sendReport("2026-12-01", "2026-12-01", T0 + 120, "Test");
    expect(sent[0]?.text).toContain("Books: 3 in Kavita, +1 this period: Dune");
    expect(sent[0]?.text).toContain("Share: 12.5 GB (data 12 GB, appdata 0.5 GB)");
    expect(sent[0]?.html).toContain("files");
    expect(sent[0]?.html).toContain("data/");
  });
});

describe("empty range", () => {
  test("a week with no samples says so and is not emailed", async () => {
    const { m, sent, db } = harness();
    await m.tick(T0);
    const r = buildReport(db, { tz: TZ, from: "2026-11-23", to: "2026-11-29", now: T0 + 60 });
    expect(r.range.hasData).toBe(false);
    expect(r.range.coveredFrom).toBeNull();
    expect(renderText(r)).toContain("No data for these days");
    expect(renderHtml(r)).not.toContain("n/a");
    await m.sendReport("2026-11-23", "2026-11-29", T0 + 60, "Weekly");
    expect(sent).toHaveLength(0);
  });
  test("range labels", async () => {
    const { rangeLabel } = await import("../src/render.js");
    expect(rangeLabel("2026-11-30", "2026-12-06")).toBe("30 Nov – 6 Dec 2026");
    expect(rangeLabel("2026-12-07", "2026-12-13")).toBe("7–13 Dec 2026");
    expect(rangeLabel("2026-12-02", "2026-12-02")).toBe("2 Dec 2026");
  });
});

describe("requests from Sonarr/Radarr", () => {
  test("titles added in the last 30 days, series ids offset, status from files", async () => {
    const now = Date.parse("2026-12-03T12:00:00Z");
    const fetchImpl = (async (input: any) => {
      const u = String(input);
      const body = u.includes("/api/v3/series")
        ? [
            { id: 3, title: "Haikyu!!", added: "2026-12-02T10:00:00Z", statistics: { percentOfEpisodes: 40 } },
            { id: 4, title: "Old Show", added: "2025-01-01T00:00:00Z", statistics: { percentOfEpisodes: 100 } },
          ]
        : [{ id: 3, title: "Song to Song", added: "2026-11-30T10:00:00Z", hasFile: true }];
      return new Response(JSON.stringify(body), { status: 200 });
    }) as any;
    const svc = { url: "http://x", apiKey: "k" };
    const r = await new MediaCollector(svc, svc, svc, fetchImpl).requests(now);
    expect(r.map((x) => [x.id, x.kind, x.title, x.status])).toEqual([
      [1_000_000_003, "tv", "Haikyu!!", "requested"],
      [3, "movie", "Song to Song", "completed"],
    ]);
  });
});
