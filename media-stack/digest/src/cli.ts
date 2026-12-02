/**
 * Look at the next digest without waiting for the schedule. Never changes what the next real digest covers.
 *   bun run src/cli.ts            print it as text
 *   bun run src/cli.ts --html     print the email HTML
 *   bun run src/cli.ts --send     email it now (a test copy)
 *   bun run src/cli.ts --days 3   cover the last 3 days instead of "since the last digest"
 */
import { loadConfig } from "./config.js";
import { buildDigest, render, type State } from "./digest.js";
import { resendMailer } from "./mail.js";
import { Miniflux } from "./miniflux.js";
import { loadState } from "./state.js";

const args = process.argv.slice(2);
const cfg = loadConfig();
const mf = new Miniflux(cfg.miniflux.url, cfg.miniflux.apiKey);
const now = Math.floor(Date.now() / 1000);

const daysIdx = args.indexOf("--days");
let state: State;
if (daysIdx >= 0) {
  const days = Number(args[daysIdx + 1]);
  if (!(days > 0 && days <= 30)) throw new Error("--days needs a number from 1 to 30");
  state = { lastEntryId: 0, lastSentAt: now - days * 86400 + 86400 };
} else {
  state = loadState(cfg.stateDir) ?? { lastEntryId: 0, lastSentAt: now - 3 * 86400 };
}

const mail = render(await buildDigest(mf, cfg, state), cfg, now);
if (args.includes("--send")) {
  await resendMailer(cfg.mail)({ ...mail, subject: `${mail.subject} (test)` });
  console.log(`sent "${mail.subject} (test)"`);
} else {
  console.log(args.includes("--html") ? mail.html : mail.text);
}
