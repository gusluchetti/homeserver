/**
 * Folder sizes under the data root. Imports are hardlinks, so a file in torrents/ and media/ is stored once:
 * each folder counts unique inodes, and `torrents-only` counts torrent files with no other link
 * (not imported, or the library copy was deleted): space that seeding alone is using.
 */
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";

export interface DirSize {
  name: string;
  bytes: number;
  files: number;
}

export const DIRS: [name: string, rel: string][] = [
  ["movies", "media/movies"],
  ["tv", "media/tv"],
  ["music", "media/music"],
  ["books", "media/books"],
  ["torrents", "torrents"],
];

async function walk(root: string, onFile: (st: { ino: number; size: number; nlink: number }) => void): Promise<void> {
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const p = join(root, e.name);
    if (e.isDirectory()) await walk(p, onFile);
    else if (e.isFile()) {
      try {
        const st = await lstat(p);
        onFile({ ino: st.ino, size: st.size, nlink: st.nlink });
      } catch {
        // vanished mid-walk
      }
    }
  }
}

export async function dirSizes(dataDir: string): Promise<DirSize[]> {
  const out: DirSize[] = [];
  let torrentsOnly = { bytes: 0, files: 0 };
  for (const [name, rel] of DIRS) {
    const seen = new Set<number>();
    const acc = { bytes: 0, files: 0 };
    await walk(join(dataDir, rel), (st) => {
      if (seen.has(st.ino)) return;
      seen.add(st.ino);
      acc.bytes += st.size;
      acc.files += 1;
      if (name === "torrents" && st.nlink === 1) {
        torrentsOnly.bytes += st.size;
        torrentsOnly.files += 1;
      }
    });
    out.push({ name, ...acc });
  }
  out.push({ name: "torrents-only", ...torrentsOnly });
  return out;
}
