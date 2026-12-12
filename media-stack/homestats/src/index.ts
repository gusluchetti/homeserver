import { Monitor } from "./collector.js";
import { loadConfig } from "./config.js";
import { openDb } from "./db.js";
import { resendMailer } from "./mail.js";
import { createHandler } from "./server.js";
import { liveSources } from "./sources.js";
import { nowSec } from "./time.js";

const config = loadConfig();
const db = openDb(`${config.stateDir}/homestats.db`);
const monitor = new Monitor({
  db,
  sources: liveSources(config),
  mail: resendMailer(config.mail),
  timezone: config.timezone,
  downMinutes: config.alerts.downMinutes,
  diskFreePct: config.alerts.diskFreePct,
  memFreePct: config.alerts.memFreePct,
  weekly: config.weekly,
});

let running = false;
async function tick(): Promise<void> {
  if (running) return; // a slow hourly pass must not overlap the next tick
  running = true;
  try {
    await monitor.tick(nowSec());
  } catch (e) {
    console.error(`${new Date().toISOString()} tick failed: ${e instanceof Error ? e.message : "unknown"}`);
  } finally {
    running = false;
  }
}

// Align ticks to the start of each minute.
setTimeout(() => {
  void tick();
  setInterval(() => void tick(), 60_000);
}, 60_000 - (Date.now() % 60_000));
void tick();

Bun.serve({ port: config.port, hostname: "0.0.0.0", fetch: createHandler(db, config.timezone, config.apiToken) });
console.log(`homestats listening on :${config.port}; weekly report weekday ${config.weekly.weekday} ${config.weekly.hour}:00 ${config.timezone}`);
