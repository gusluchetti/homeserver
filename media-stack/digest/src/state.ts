/** The digest's only state: a small JSON file in STATE_DIR. */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { State } from "./digest.js";

const isInt = (v: unknown): v is number => Number.isInteger(v);
const file = (dir: string) => `${dir}/state.json`;

export function loadState(dir: string): State | null {
  if (!existsSync(file(dir))) return null;
  const s: unknown = JSON.parse(readFileSync(file(dir), "utf8"));
  if (typeof s === "object" && s !== null && "lastEntryId" in s && "lastSentAt" in s && isInt(s.lastEntryId) && isInt(s.lastSentAt)) {
    return { lastEntryId: s.lastEntryId, lastSentAt: s.lastSentAt };
  }
  throw new Error(`${file(dir)} is not valid state`);
}

export function saveState(dir: string, s: State): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(`${file(dir)}.tmp`, JSON.stringify(s));
  renameSync(`${file(dir)}.tmp`, file(dir));
}
