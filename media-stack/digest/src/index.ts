/** Checks once a minute whether a digest is due and sends it. A digest missed while the server was off goes out on the next start. */
import { writeFileSync } from "node:fs";
import { loadConfig } from "./config.js";
import { buildDigest, render, type State } from "./digest.js";
import { resendMailer } from "./mail.js";
import { Miniflux } from "./miniflux.js";
import { lastDueSlot } from "./schedule.js";
import { loadState, saveState } from "./state.js";

const cfg = loadConfig();
const mf = new Miniflux(cfg.miniflux.url, cfg.miniflux.apiKey);
const send = resendMailer(cfg.mail);
const RETRY_SEC = 15 * 60;
const now = () => Math.floor(Date.now() / 1000);
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

let state: State | null = loadState(cfg.stateDir);
let lastFailure = 0;

async function tick(): Promise<void> {
  writeFileSync("/tmp/heartbeat", String(Date.now()));
  if (!state) {
    // First start: the first digest covers what arrives from now on.
    state = { lastEntryId: await mf.latestEntryId(), lastSentAt: now() };
    saveState(cfg.stateDir, state);
    console.log("digest: started fresh; first digest covers new entries from now");
    return;
  }
  const due = lastDueSlot(cfg.timezone, cfg.days, cfg.hour, now());
  if (state.lastSentAt >= due || now() - lastFailure < RETRY_SEC) return;
  try {
    const d = await buildDigest(mf, cfg, state);
    const items = d.sections.reduce((n, s) => n + s.items.length, 0);
    if (items) {
      await send(render(d, cfg, now()));
      console.log(`digest: sent ${items} items in ${d.sections.length} sections`);
    } else {
      console.log("digest: nothing new, no email");
    }
    state = { lastEntryId: d.upToId, lastSentAt: now() };
    saveState(cfg.stateDir, state);
  } catch (e) {
    lastFailure = now();
    console.error(`digest: failed, retrying in 15 min: ${message(e)}`);
  }
}

console.log(`digest: sending on ISO weekdays ${cfg.days.join(",")} at ${cfg.hour}:00 (${cfg.timezone})`);
const loop = () => tick().catch((e: unknown) => console.error(`digest: ${message(e)}`));
await loop();
setInterval(() => void loop(), 60_000);
