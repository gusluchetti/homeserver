import { clean, type Coerced } from "../sanitize.js";

/** `{ name }` objects as Sonarr/Radarr list languages and custom formats. */
export type RawNamed = { name?: string | null } | null;

/** A rejection: Sonarr/Radarr send `{ reason, message }` objects, the quick search plain strings. */
export type RawRejection = string | { reason?: string | null; message?: string | null } | null;

/** Answer to a release push (Sonarr/Lidarr send one decision, or a list of them). */
export interface RawPushResult {
  approved?: boolean;
  rejections?: RawRejection[] | null;
}

export interface RawHistory {
  id?: number;
  eventType?: string;
  sourceTitle?: string;
}

export interface RawQueueRecord {
  title?: string | null;
  size?: number;
  sizeleft?: number;
  status?: string | null;
  trackedDownloadStatus?: string;
  errorMessage?: Coerced | null;
  statusMessages?: { messages?: string[] | null }[] | null;
  estimatedCompletionTime?: string | null;
  seriesId?: number;
  movieId?: number;
  series?: { title?: string } | null;
  episode?: { seasonNumber?: number; episodeNumber?: number } | null;
  movie?: { title?: string } | null;
  artist?: { artistName?: string } | null;
  album?: { title?: string } | null;
}

export interface QueueItem {
  source: "sonarr" | "radarr" | "lidarr";
  title: string;
  release: string;
  progressPct: number;
  eta: string | null;
  status: string;
  warning: string | null;
  seriesId?: number;
  movieId?: number;
}

const pad2 = (n: number | undefined) => String(n ?? 0).padStart(2, "0");
const UNTITLED = "(untitled)";

function queueTitle(source: QueueItem["source"], q: RawQueueRecord): string {
  if (source === "sonarr") return `${q.series?.title ?? q.title ?? UNTITLED}${q.episode ? ` S${pad2(q.episode.seasonNumber)}E${pad2(q.episode.episodeNumber)}` : ""}`;
  if (source === "lidarr") return q.artist?.artistName && q.album?.title ? `${q.artist.artistName} - ${q.album.title}` : (q.title ?? UNTITLED);
  return q.movie?.title ?? q.title ?? UNTITLED;
}

function queueStatus(q: RawQueueRecord): string {
  const flagged = q.trackedDownloadStatus === "warning" || q.trackedDownloadStatus === "error";
  return flagged ? `${q.status} (${q.trackedDownloadStatus})` : (q.status ?? "unknown");
}

export function normalizeQueue(source: QueueItem["source"], records: RawQueueRecord[]): QueueItem[] {
  return records.map((q) => {
    const size = Number(q.size) || 0;
    const left = Number(q.sizeleft) || 0;
    const warning = q.errorMessage ? String(q.errorMessage) : (q.statusMessages ?? []).flatMap((m) => m.messages ?? [])[0];
    return {
      source,
      title: clean(queueTitle(source, q), 120),
      release: clean(q.title, 120),
      progressPct: size > 0 ? Math.max(0, Math.min(100, Math.round(((size - left) / size) * 100))) : 0,
      eta: q.estimatedCompletionTime ?? null,
      status: clean(queueStatus(q), 40),
      warning: warning === undefined ? null : clean(warning, 160),
      seriesId: q.seriesId,
      movieId: q.movieId,
    };
  });
}

/**
 * One interactive-search result as Sonarr/Radarr's /release answers it; the quick search (tools.ts) builds the same
 * shape from Prowlarr results, adding `push`, `note` and `resolution`.
 */
export interface RawRelease {
  guid?: string;
  indexerId?: number;
  title?: Coerced | null;
  size?: number;
  seeders?: number | null;
  leechers?: number | null;
  /** Days; Radarr also sends ageHours. */
  age?: number | null;
  ageHours?: Coerced;
  indexer?: string | null;
  releaseGroup?: string | null;
  quality?: { quality?: { name?: string | null } | null } | null;
  languages?: RawNamed[] | null;
  customFormats?: RawNamed[] | null;
  customFormatScore?: Coerced | null;
  /** Series only. */
  fullSeason?: boolean;
  seasonNumber?: number;
  episodeNumbers?: number[] | null;
  approved?: boolean;
  rejected?: boolean;
  rejections?: RawRejection[] | null;
  /** Quick search only: vertical resolution (ranking), how a guessed name was read, and what to push to Sonarr. */
  resolution?: number;
  note?: string;
  push?: PushRelease;
}

/** One interactive-search result, shaped for a person choosing between releases. */
export interface ReleaseOption {
  /** 1-based position in the list shown; grab_release takes this number. */
  n: number;
  title: string;
  quality: string;
  sizeGb: number;
  seeders: number | null;
  leechers: number | null;
  ageDays: number | null;
  indexer: string;
  group: string | null;
  languages: string[];
  customFormats: string[];
  score: number;
  /** Series only: a full-season pack, or the episode numbers it covers. */
  fullSeason?: boolean;
  episodes?: number[];
  approved: boolean;
  rejections: string[];
  /** Other indexers carrying the same release (same name words and size); the listed one is the copy Sonarr/Radarr ranks first. */
  alsoOn?: string[];
  /** How the quick search read it, when that is a guess (a batch named without a season). */
  note?: string;
}

interface ReleaseKeyBase {
  guid: string;
  indexerId: number;
  title: string;
  approved: boolean;
}

/**
 * What grab_release needs: a release from Sonarr/Radarr's search cache (guid + indexerId), or, for quick-search
 * results that came straight from Prowlarr, the links to push to Sonarr (which then checks it against the profile).
 */
export type ReleaseKey = (ReleaseKeyBase & { via: "cache" }) | (ReleaseKeyBase & { via: "push"; push: PushRelease });

export interface PushRelease {
  title: string;
  magnetUrl: string | null;
  downloadUrl: string | null;
  publishDate: string | null;
  size: number;
  seeders: number | null;
  indexer: string;
  seriesId: number;
  /** Sonarr IndexerFlags bits; custom formats can score them (e.g. freeleech). */
  indexerFlags?: number;
}

/** What Sonarr's parser makes of a release name, plus the episodes it maps to for the matched series. */
export interface ParsedRelease {
  seriesId: number | null;
  fullSeason: boolean;
  /** Seasons and episodes the release covers (empty when Sonarr can't map it). */
  episodes: { season: number; episode: number }[];
  quality: string;
  resolution: number;
  languages: string[];
  customFormats: string[];
  score: number;
  group: string | null;
}

/** A quality profile plus Sonarr's size limits and seeder minimums, enough to estimate whether a release fits without Sonarr's full decision. */
export interface ProfileRules {
  allowed: Set<string>;
  minScore: number;
  /** Profile scores of custom formats made only of indexer-flag conditions: the parser can't see flags, so the search adds these itself. */
  flagScores: { mask: number; score: number; name: string }[];
  /** Quality definitions: MB per minute of runtime (max null = no limit). */
  sizes: Map<string, { min: number; max: number | null }>;
  /** Minimum seeders per indexer, by its Prowlarr name. */
  minSeeders: Map<string, number>;
}

/** Bytes as Sonarr writes them in rejections ("166.8 MB", "1.2 GB"). */
const humanSize = (b: number) => (b >= 1024 ** 3 ? `${(b / 1024 ** 3).toFixed(1)} GB` : `${(b / 1024 ** 2).toFixed(1)} MB`);

/** Score that flag-only custom formats add for these indexer flags. */
export function flagScore(flags: number, rules: ProfileRules): { score: number; names: string[] } {
  const hit = rules.flagScores.filter((f) => (flags & f.mask) !== 0);
  return { score: hit.reduce((n, f) => n + f.score, 0), names: hit.map((f) => f.name) };
}

/**
 * Estimated verdict for a parsed release, with Sonarr's own rules and wording: allowed quality, minimum custom format
 * score, size per episode against the quality definition (runtime x episodes), and the indexer's minimum seeders.
 * Sonarr makes the real decision when the release is pushed.
 */
export function profileFit(p: ParsedRelease, rules: ProfileRules, r?: { size: number; seeders: number | null; indexer: string; episodes: number; runtime: number }): string[] {
  const out: string[] = [];
  if (!rules.allowed.has(p.quality)) out.push(`${p.quality || "Unknown"} is not wanted in profile`);
  if (p.score < rules.minScore) out.push(`Custom Formats score ${p.score} is below the profile minimum ${rules.minScore}`);
  if (!r) return out;
  const def = rules.sizes.get(p.quality);
  if (def && r.size > 0 && r.runtime > 0 && r.episodes > 0) {
    const per = 1024 ** 2 * r.runtime * r.episodes;
    if (r.size < def.min * per) out.push(`${humanSize(r.size)} is smaller than minimum allowed ${humanSize(def.min * per)} (for ${r.runtime}min)`);
    else if (def.max && r.size > def.max * per) out.push(`${humanSize(r.size)} is larger than maximum allowed ${humanSize(def.max * per)} (for ${r.runtime}min)`);
  }
  const min = rules.minSeeders.get(r.indexer);
  if (min !== undefined && r.seeders !== null && r.seeders < min) out.push(`Not enough seeders: ${r.seeders}. Minimum seeders: ${min}`);
  return out;
}

/** The names in a list of `{ name }` objects, cleaned; unnamed entries dropped. */
export const names = (list: RawNamed[] | null | undefined, max: number): string[] => (list ?? []).map((x) => clean(x?.name, max)).filter(Boolean);

export const rejectionTexts = (list: RawRejection[] | null | undefined, max: number): string[] =>
  (list ?? []).map((x) => clean(typeof x === "string" ? x : (x?.message ?? x?.reason ?? ""), max));

const isApproved = (r: RawRelease): boolean => !!r.approved || (!r.rejected && !(r.rejections ?? []).length);
const sizeOf = (r: RawRelease) => Number(r.size) || 0;

/** Same release = same name words (any order, any separators, ignoring "mkv") and sizes within 1.5%. */
const nameWords = (r: RawRelease) => (String(r.title ?? "").toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((w) => w !== "mkv").sort().join(" ");
const sameRelease = (a: RawRelease, b: RawRelease) => nameWords(a) === nameWords(b) && Math.abs(sizeOf(a) - sizeOf(b)) <= 0.015 * Math.max(sizeOf(a), sizeOf(b));

function ageDays(r: RawRelease): number | null {
  if (typeof r.age === "number") return r.age;
  const hours = Number(r.ageHours ?? NaN);
  return Number.isFinite(hours) ? Math.round(hours / 24) : null;
}

function toOption(r: RawRelease, copies: RawRelease[], n: number): ReleaseOption {
  return {
    n,
    title: clean(r.title, 160),
    quality: clean(r.quality?.quality?.name, 30),
    sizeGb: Math.round(sizeOf(r) / 1e8) / 10,
    seeders: r.seeders ?? null,
    leechers: r.leechers ?? null,
    ageDays: ageDays(r),
    indexer: clean(r.indexer, 40),
    group: r.releaseGroup ? clean(r.releaseGroup, 40) : null,
    languages: names(r.languages, 30),
    customFormats: names(r.customFormats, 40),
    score: Number(r.customFormatScore ?? 0),
    ...(r.seasonNumber !== undefined || r.fullSeason !== undefined ? { fullSeason: !!r.fullSeason, episodes: r.fullSeason ? [] : (r.episodeNumbers ?? []).map(Number) } : {}),
    approved: isApproved(r),
    rejections: rejectionTexts(r.rejections?.slice(0, 3), 120),
    ...(copies.length ? { alsoOn: copies.map((c) => `${clean(c.indexer, 40)} (${c.seeders ?? "?"} seeders)`) } : {}),
    ...(r.note ? { note: clean(r.note, 120) } : {}),
  };
}

function toKey(r: RawRelease): ReleaseKey {
  const base = { guid: String(r.guid), indexerId: Number(r.indexerId), title: clean(r.title, 160), approved: isApproved(r) };
  return r.push ? { via: "push", ...base, push: r.push } : { via: "cache", ...base };
}

/** Interactive-search results in Sonarr/Radarr's own ranking (the order their API returns), accepted ones first. */
export function releaseOptions(list: RawRelease[], opts: { includeRejected?: boolean; limit?: number } = {}): { options: ReleaseOption[]; keys: ReleaseKey[] } {
  // The same release often comes from several indexers, with the words of its name in another order: one row
  // per release, the first copy leading.
  const rows: { first: RawRelease; copies: RawRelease[] }[] = [];
  // The stable sort keeps Sonarr/Radarr's own order within accepted and within rejected.
  for (const r of list.filter((x) => opts.includeRejected || isApproved(x)).sort((a, b) => Number(isApproved(b)) - Number(isApproved(a)))) {
    const row = rows.find((x) => sameRelease(x.first, r));
    if (row) row.copies.push(r);
    else rows.push({ first: r, copies: [] });
  }
  rows.splice(opts.limit ?? 10);
  return { options: rows.map((x, i) => toOption(x.first, x.copies, i + 1)), keys: rows.map((x) => toKey(x.first)) };
}
