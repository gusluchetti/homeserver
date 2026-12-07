/**
 * Folder sizes under the data root. Imports are hardlinks, so a file in torrents/ and media/ is stored once:
 * each folder counts unique inodes, and `torrents-only` counts torrent files with no other link
 * (not imported, or the library copy was deleted): space that seeding alone is using.
 */
import { join } from "node:path";
import { walk } from "./files.js";

export interface DirSize {
  name: string;
  bytes: number;
  files: number;
}

const DIRS: [name: string, rel: string][] = [
  ["movies", "media/movies"],
  ["tv", "media/tv"],
  ["music", "media/music"],
  ["books", "media/books"],
  ["torrents", "torrents"],
];

export async function dirSizes(dataDir: string): Promise<DirSize[]> {
  const out: DirSize[] = [];
  const torrentsOnly = { bytes: 0, files: 0 };
  for (const [name, rel] of DIRS) {
    const seen = new Set<number>();
    const acc = { bytes: 0, files: 0 };
    await walk(join(dataDir, rel), null, (_path, st) => {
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
