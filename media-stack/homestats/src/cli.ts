/**
 * On-demand report from inside the container:
 *   bun run report                       today so far
 *   bun run report --date 2026-12-01
 *   bun run report --from 2026-11-24 --to 2026-11-30 [--send]
 *   bun run report --last-week [--send]
 *   bun run report --html                prints the email HTML instead of text
 *   bun run report --json                prints the report data as JSON
 *   bun run report --test-alert          sends a test alert email
 */
import { parseArgs } from "node:util";
import { loadConfig } from "./config.js";
import { openDb } from "./db.js";
import { resendMailer } from "./mail.js";
import { liveSources } from "./sources.js";
import { buildReport } from "./report.js";
import { renderHtml, renderText } from "./render.js";
import { dayKey, dayRange, nowSec, previousWeek } from "./time.js";

const { values } = parseArgs({
  options: {
    date: { type: "string" },
    from: { type: "string" },
    to: { type: "string" },
    "last-week": { type: "boolean" },
    send: { type: "boolean" },
    json: { type: "boolean" },
    html: { type: "boolean" },
    "test-alert": { type: "boolean" },
  },
});

const config = loadConfig();
const mail = resendMailer(config.mail);
const now = nowSec();

if (values["test-alert"]) {
  await mail({ subject: "[homeserver] Test alert", text: "This is a test alert from homestats. Real alerts look like this one." });
  console.log("test alert sent");
  process.exit(0);
}

const db = openDb(`${config.stateDir}/homestats.db`);
let from = values.date ?? values.from ?? dayKey(config.timezone, now);
let to = values.date ?? values.to ?? from;
if (values["last-week"]) ({ from, to } = previousWeek(config.timezone, now));
const report = buildReport(db, { tz: config.timezone, from, to, now });
const range = dayRange(config.timezone, from, to);
report.files = await liveSources(config).files(range.start, range.end);
const output = (): string => {
  if (values.json) return JSON.stringify(report, null, 2);
  return values.html ? renderHtml(report) : renderText(report);
};
console.log(output());
if (values.send) {
  await mail({ subject: `[homeserver] Report ${report.range.label}`, text: renderText(report), html: renderHtml(report) });
  console.log(`\nsent to ${config.mail.to}`);
}
