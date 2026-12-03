/**
 * For the report: books added to the Kavita folder in a time range, and how much space each top-level
 * folder of the file share uses. Read at report time (once a week), not stored.
 */
import { lstat, readdir } from "node:fs/promises";
import { basename, extname, join } from "node:path";

export interface FilesSummary {
  books: { total: number; added: string[] } | null;
  share: { gb: number; folders: { name: string; gb: number }[] } | null;
}

export const BOOK_EXT = new Set([".epub", ".pdf", ".mobi", ".azw3", ".cbz", ".cbr", ".cb7", ".cbt"]);

type Visit = (path: string, st: { ino: number; dev: number; blocks: number; ctimeMs: number }) => void;

/** Walks files only (no symlinks), staying on one filesystem. Unreadable folders are skipped. */
async function walk(root: string, dev: number | null, onFile: Visit): Promise<void> {
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const p = join(root, e.name);
    if (!e.isDirectory() && !e.isFile()) continue;
    let st;
    try {
      st = await lstat(p);
    } catch {
      continue; // vanished mid-walk
    }
    if (dev !== null && st.dev !== dev) continue;
    if (e.isDirectory()) await walk(p, dev, onFile);
    else onFile(p, st);
  }
}

/** Books under `dir`; `added` are those that appeared in [start, end) (ctime: set when the file or link is created). */
export async function books(dir: string, start: number, end: number): Promise<FilesSummary["books"]> {
  try {
    await lstat(dir);
  } catch {
    return null;
  }
  let total = 0;
  const added: { name: string; t: number }[] = [];
  await walk(dir, null, (p, st) => {
    const ext = extname(p).toLowerCase();
    if (!BOOK_EXT.has(ext)) return;
    total += 1;
    const t = st.ctimeMs / 1000;
    if (t >= start && t < end) added.push({ name: basename(p, extname(p)), t });
  });
  return { total, added: added.sort((a, b) => a.t - b.t).map((a) => a.name) };
}

/** Disk space used per top-level folder of the share (loose files grouped as "(files)"). Hardlinks count once. */
export async function shareUsage(dir: string): Promise<FilesSummary["share"]> {
  let rootSt;
  try {
    rootSt = await lstat(dir);
  } catch {
    return null;
  }
  const seen = new Set<string>();
  const by = new Map<string, number>();
  const rootLen = dir.replace(/\/+$/, "").length + 1;
  await walk(dir, rootSt.dev, (p, st) => {
    const key = `${st.dev}:${st.ino}`;
    if (seen.has(key)) return;
    seen.add(key);
    const rest = p.slice(rootLen);
    const top = rest.includes("/") ? rest.slice(0, rest.indexOf("/")) : "(files)";
    by.set(top, (by.get(top) ?? 0) + st.blocks * 512);
  });
  const gb = (b: number) => Math.round(b / 1e8) / 10;
  const folders = [...by].map(([name, b]) => ({ name, gb: gb(b) })).sort((a, b) => b.gb - a.gb);
  return { gb: gb([...by.values()].reduce((a, b) => a + b, 0)), folders };
}
