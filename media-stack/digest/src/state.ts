/** The digest's only state: a small JSON file in STATE_DIR. */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { State } from "./digest.js";

const file = (dir: string) => `${dir}/state.json`;

export function loadState(dir: string): State | null {
  if (!existsSync(file(dir))) return null;
  const s = JSON.parse(readFileSync(file(dir), "utf8")) as Partial<State>;
  if (!Number.isInteger(s.lastEntryId) || !Number.isInteger(s.lastSentAt)) throw new Error(`${file(dir)} is not valid state`);
  return s as State;
}

export function saveState(dir: string, s: State): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(`${file(dir)}.tmp`, JSON.stringify(s));
  renameSync(`${file(dir)}.tmp`, file(dir));
}
