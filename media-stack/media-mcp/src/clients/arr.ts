import { clean } from "../sanitize.js";
import { HttpError, JsonClient, type ClientOptions } from "./http.js";

/** Radarr's interactive search hits every indexer live; list_releases answers "still searching" long before this. */
export const RELEASE_SEARCH_TIMEOUT_MS = 300_000;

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

export function normalizeQueue(source: QueueItem["source"], records: any[]): QueueItem[] {
  return records.map((q) => {
    const size = Number(q.size) || 0;
    const left = Number(q.sizeleft) || 0;
    const msgs: string[] = [
      ...(q.errorMessage ? [String(q.errorMessage)] : []),
      ...((q.statusMessages ?? []).flatMap((m: any) => m.messages ?? []) as string[]),
    ];
    const title =
      source === "sonarr"
        ? (q.series?.title ?? q.title)
        : source === "lidarr"
          ? (q.artist?.artistName && q.album?.title ? `${q.artist.artistName} - ${q.album.title}` : q.title)
          : (q.movie?.title ?? q.title);
    const ep = source === "sonarr" && q.episode ? ` S${String(q.episode.seasonNumber).padStart(2, "0")}E${String(q.episode.episodeNumber).padStart(2, "0")}` : "";
    return {
      source,
      title: clean(`${title}${ep}`, 120),
      release: clean(q.title, 120),
      progressPct: size > 0 ? Math.max(0, Math.min(100, Math.round(((size - left) / size) * 100))) : 0,
      eta: q.estimatedCompletionTime ?? null,
      status: clean(q.trackedDownloadStatus === "warning" || q.trackedDownloadStatus === "error" ? `${q.status} (${q.trackedDownloadStatus})` : (q.status ?? "unknown"), 40),
      warning: msgs.length ? clean(msgs[0], 160) : null,
      seriesId: q.seriesId,
      movieId: q.movieId,
    };
  });
}

export interface HistoryEvent {
  event: string;
  date: string;
  release: string;
  detail: string | null;
}

export interface ReleaseSummary {
  total: number;
  approved: number;
  best: { release: string; quality: string; seeders: number | null; indexer: string } | null;
  topRejections: { reason: string; count: number }[];
}

/** Sonarr/Radarr history: grabs, failures, imports, ignored downloads (newest first). */
function normalizeHistory(records: any[], limit = 8): HistoryEvent[] {
  return records
    .filter((r) => ["grabbed", "downloadFailed", "downloadFolderImported", "downloadIgnored", "importFailed"].includes(r.eventType))
    .sort((a, b) => String(b.date).localeCompare(String(a.date)))
    .slice(0, limit)
    .map((r) => ({
      event: String(r.eventType),
      date: String(r.date ?? ""),
      release: clean(r.sourceTitle, 120),
      detail: r.data?.message || r.data?.reason ? clean(r.data.message ?? r.data.reason, 160) : null,
    }));
}

/** Interactive-search results (nothing is grabbed): how many releases exist, how many pass the profile, and why the rest fail. */
export function summarizeReleases(list: any[]): ReleaseSummary {
  const reasons = new Map<string, number>();
  for (const r of list) {
    for (const x of r.rejections ?? []) {
      // Older APIs return strings, newer ones {reason, message}; strip per-release numbers so reasons group.
      const text = clean(typeof x === "string" ? x : (x?.message ?? x?.reason ?? ""), 120).replace(/\d+(\.\d+)?/g, "#");
      if (text) reasons.set(text, (reasons.get(text) ?? 0) + 1);
    }
  }
  const ok = list.filter((r) => r.approved || (!r.rejected && !(r.rejections ?? []).length));
  const best = ok.sort((a, b) => Number(b.customFormatScore ?? 0) - Number(a.customFormatScore ?? 0) || Number(b.seeders ?? 0) - Number(a.seeders ?? 0))[0];
  return {
    total: list.length,
    approved: ok.length,
    best: best
      ? { release: clean(best.title, 120), quality: clean(best.quality?.quality?.name, 30), seeders: best.seeders ?? null, indexer: clean(best.indexer, 40) }
      : null,
    topRejections: [...reasons].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([reason, count]) => ({ reason, count })),
  };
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

/**
 * What grab_release needs: a release from Sonarr/Radarr's search cache (guid + indexerId), or, for quick-search
 * results that came straight from Prowlarr, the links to push to Sonarr (which then checks it against the profile).
 */
export interface ReleaseKey {
  guid: string;
  indexerId: number;
  title: string;
  approved: boolean;
  push?: PushRelease;
}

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

const isApproved = (r: any): boolean => !!r.approved || (!r.rejected && !(r.rejections ?? []).length);

/** Interactive-search results in Sonarr/Radarr's own ranking (the order their API returns), accepted ones first. */
export function releaseOptions(list: any[], opts: { includeRejected?: boolean; limit?: number } = {}): { options: ReleaseOption[]; keys: ReleaseKey[] } {
  // The same release often comes from several indexers, with the words of its name in another order.
  // Same release = same name words (any order, any separators, ignoring "mkv") and sizes within 1.5%.
  const words = (r: any) => (String(r.title ?? "").toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((w) => w !== "mkv").sort().join(" ");
  const size = (r: any) => Number(r.size) || 0;
  const rows: any[][] = [];
  // The stable sort keeps Sonarr/Radarr's own order within accepted and within rejected.
  for (const r of list.filter((r) => opts.includeRejected || isApproved(r)).sort((a, b) => Number(isApproved(b)) - Number(isApproved(a)))) {
    const g = rows.find(([x]) => words(x) === words(r) && Math.abs(size(x) - size(r)) <= 0.015 * Math.max(size(x), size(r)));
    if (g) g.push(r);
    else rows.push([r]);
  }
  rows.splice(opts.limit ?? 10);
  const options = rows.map(([r, ...copies], i): ReleaseOption => ({
    n: i + 1,
    title: clean(r.title, 160),
    quality: clean(r.quality?.quality?.name, 30),
    sizeGb: Math.round((Number(r.size) || 0) / 1e8) / 10,
    seeders: r.seeders ?? null,
    leechers: r.leechers ?? null,
    ageDays: r.age !== undefined ? Number(r.age) : r.ageHours !== undefined ? Math.round(Number(r.ageHours) / 24) : null,
    indexer: clean(r.indexer, 40),
    group: r.releaseGroup ? clean(r.releaseGroup, 40) : null,
    languages: (r.languages ?? []).map((l: any) => clean(l?.name, 30)).filter(Boolean),
    customFormats: (r.customFormats ?? []).map((c: any) => clean(c?.name, 40)).filter(Boolean),
    score: Number(r.customFormatScore ?? 0),
    ...(r.seasonNumber !== undefined || r.fullSeason !== undefined
      ? { fullSeason: !!r.fullSeason, episodes: r.fullSeason ? [] : ((r.episodeNumbers ?? []) as number[]).map(Number) }
      : {}),
    approved: isApproved(r),
    rejections: (r.rejections ?? []).slice(0, 3).map((x: any) => clean(typeof x === "string" ? x : (x?.message ?? x?.reason ?? ""), 120)),
    ...(copies.length ? { alsoOn: copies.map((c: any) => `${clean(c.indexer, 40)} (${c.seeders ?? "?"} seeders)`) } : {}),
    ...(r.note ? { note: clean(r.note, 120) } : {}),
  }));
  const keys = rows.map(([r]) => ({ guid: String(r.guid), indexerId: Number(r.indexerId), title: clean(r.title, 160), approved: isApproved(r), ...(r.push ? { push: r.push as PushRelease } : {}) }));
  return { options, keys };
}

/**
 * Where a new title goes. Anime: the quality profile whose name starts with "[Anime]" (Recyclarr's naming), the
 * "anime" tag and, for series, the anime series type. Everything else: the "Standard" profile (else the first
 * non-anime one). Root folder: the first one.
 */
export interface AddTarget {
  qualityProfileId: number;
  rootFolderPath: string;
  tags: number[];
  seriesType?: string;
  seasonFolder?: boolean;
  minimumAvailability?: string;
}

function routeTarget(
  profiles: { id: number; name: string }[],
  folders: { path: string }[],
  tags: { id: number; label: string }[],
  anime: boolean,
  extra: Partial<AddTarget>,
): AddTarget {
  const isAnime = (p: { name: string }) => p.name.startsWith("[Anime]");
  const profile = anime ? (profiles.find(isAnime) ?? profiles.find((p) => p.name === "Standard")) : (profiles.find((p) => p.name === "Standard") ?? profiles.find((p) => !isAnime(p)));
  if (!profile || !folders[0]) throw new HttpError("Sonarr/Radarr", 0, "Sonarr/Radarr has no quality profile or root folder set up");
  const animeTag = tags.find((t) => t.label === "anime")?.id;
  return { qualityProfileId: profile.id, rootFolderPath: folders[0].path, tags: anime && animeTag ? [animeTag] : [], ...extra };
}

export interface SeriesInfo {
  id: number;
  title: string;
  /** First-aired year, when Sonarr has it. */
  year?: number;
  /** Minutes per episode (0 when unknown). */
  runtime: number;
  seriesType: string;
  qualityProfileId?: number;
  monitored: boolean;
  episodeFileCount: number;
  episodeCount: number;
  missing: number;
  path: string;
  /** Per season: files on disk vs episodes that exist (monitored or not). */
  seasons: { season: number; downloaded: number; total: number; monitored: boolean }[];
  /** Other names releases go by (romaji, "2nd Season"); season -1 = every season. */
  altTitles: { title: string; season: number }[];
}

export class SonarrClient extends JsonClient {
  constructor(opts: ClientOptions) {
    super("Sonarr", opts, (key) => ({ "X-Api-Key": key }));
  }

  async seriesByTmdb(tmdbId: number): Promise<SeriesInfo | null> {
    // Sonarr's /series ignores ?tmdbId= (only tvdbId is filterable), so filter the list ourselves.
    const list = await this.request<any[]>("GET", "/api/v3/series");
    const s = (list ?? []).find((x) => Number(x.tmdbId) === tmdbId);
    if (!s) return null;
    const have = Number(s.statistics?.episodeFileCount ?? 0);
    const total = Number(s.statistics?.episodeCount ?? 0);
    return {
      id: s.id,
      title: clean(s.title, 120),
      ...(Number(s.year) > 0 ? { year: Number(s.year) } : {}),
      runtime: Number(s.runtime) || 0,
      seriesType: s.seriesType,
      qualityProfileId: s.qualityProfileId,
      monitored: !!s.monitored,
      episodeFileCount: have,
      episodeCount: total,
      missing: Math.max(0, total - have),
      path: clean(s.path, 200),
      seasons: (s.seasons ?? []).map((x: any) => ({
        season: Number(x.seasonNumber),
        downloaded: Number(x.statistics?.episodeFileCount ?? 0),
        total: Number(x.statistics?.totalEpisodeCount ?? x.statistics?.episodeCount ?? 0),
        monitored: !!x.monitored,
      })),
      altTitles: (s.alternateTitles ?? []).map((a: any) => ({ title: clean(a.title, 120), season: Number(a.sceneSeasonNumber ?? a.seasonNumber ?? -1) })).filter((a: { title: string }) => a.title),
    };
  }

  /** Run a release name through Sonarr's parser (local, fast): series match, episodes, quality, custom formats. */
  async parse(title: string): Promise<ParsedRelease> {
    const r = await this.request<any>("GET", "/api/v3/parse", { title });
    const info = r?.parsedEpisodeInfo ?? {};
    const q = info.quality?.quality ?? r?.quality?.quality ?? {};
    return {
      seriesId: r?.series?.id ?? null,
      fullSeason: !!info.fullSeason,
      episodes: (r?.episodes ?? []).map((e: any) => ({ season: Number(e.seasonNumber), episode: Number(e.episodeNumber) })),
      quality: clean(q.name, 30),
      resolution: Number(q.resolution ?? 0),
      languages: (r?.languages ?? info.languages ?? []).map((l: any) => clean(l?.name, 30)).filter(Boolean),
      customFormats: (r?.customFormats ?? []).map((c: any) => clean(c?.name, 40)).filter(Boolean),
      score: Number(r?.customFormatScore ?? 0),
      group: info.releaseGroup ? clean(info.releaseGroup, 40) : null,
    };
  }

  async profileRules(profileId: number): Promise<ProfileRules> {
    const [p, formats, definitions, indexers] = await Promise.all([
      this.request<any>("GET", `/api/v3/qualityprofile/${profileId}`),
      this.request<any[]>("GET", "/api/v3/customformat").catch(() => [] as any[]),
      this.request<any[]>("GET", "/api/v3/qualitydefinition").catch(() => [] as any[]),
      this.request<any[]>("GET", "/api/v3/indexer").catch(() => [] as any[]),
    ]);
    const allowed = new Set<string>();
    for (const item of p?.items ?? []) {
      if (!item.allowed) continue;
      if (item.quality?.name) allowed.add(item.quality.name);
      for (const sub of item.items ?? []) if (sub.quality?.name) allowed.add(sub.quality.name);
    }
    const scoreOf = new Map<number, number>((p?.formatItems ?? []).map((f: any) => [Number(f.format), Number(f.score ?? 0)]));
    const flagScores: ProfileRules["flagScores"] = [];
    for (const cf of formats ?? []) {
      const specs = cf?.specifications ?? [];
      const score = scoreOf.get(Number(cf?.id)) ?? 0;
      if (!score || !specs.length || !specs.every((x: any) => x.implementation === "IndexerFlagSpecification" && !x.negate)) continue;
      const value = (x: any) => Number(Array.isArray(x.fields) ? x.fields.find((f: any) => f.name === "value")?.value : x.fields?.value) || 0;
      flagScores.push({ mask: specs.reduce((m: number, x: any) => m | value(x), 0), score, name: clean(cf.name, 40) });
    }
    const sizes: ProfileRules["sizes"] = new Map();
    for (const d of definitions ?? []) if (d?.quality?.name) sizes.set(clean(d.quality.name, 30), { min: Number(d.minSize) || 0, max: Number(d.maxSize) || null });
    const minSeeders: ProfileRules["minSeeders"] = new Map();
    for (const i of indexers ?? []) {
      const v = (i?.fields ?? []).find((f: any) => f.name === "minimumSeeders")?.value;
      // Indexers synced from Prowlarr are named "<Prowlarr name> (Prowlarr)".
      if (v !== undefined && v !== null) minSeeders.set(String(i.name ?? "").replace(/\s*\(Prowlarr\)$/, ""), Number(v));
    }
    return { allowed, minScore: Number(p?.minFormatScore ?? 0), flagScores, sizes, minSeeders };
  }

  /**
   * Hand a release found outside Sonarr to it; Sonarr checks it against the profile and grabs it only if it fits.
   * Sonarr answers "approved" even when sending it to the download client then fails (a bad link), so `sent` is
   * whether a new "grabbed" event for it shows up in the series' history.
   */
  async push(r: PushRelease): Promise<{ approved: boolean; sent: boolean; rejections: string[] }> {
    const grabbed = async () => ((await this.request<any[]>("GET", "/api/v3/history/series", { seriesId: r.seriesId })) ?? []).filter((e) => e.eventType === "grabbed");
    const before = new Set((await grabbed()).map((e) => e.id));
    const out = await this.request<any>("POST", "/api/v3/release/push", undefined, {
      title: r.title,
      magnetUrl: r.magnetUrl,
      downloadUrl: r.downloadUrl ?? r.magnetUrl,
      protocol: "torrent",
      publishDate: r.publishDate ?? new Date().toISOString(),
      size: r.size,
      seeders: r.seeders,
      indexer: r.indexer,
      seriesId: r.seriesId,
      indexerFlags: r.indexerFlags ?? 0,
    });
    const d = (Array.isArray(out) ? out : [out])[0] ?? {};
    const approved = !!d.approved;
    // Sonarr sends the release before answering the push, so its grab is already in the history.
    const sent = approved && (await grabbed()).some((e) => !before.has(e.id) && e.sourceTitle === r.title);
    return {
      approved,
      sent,
      rejections: (d.rejections ?? []).map((x: any) => clean(typeof x === "string" ? x : (x?.message ?? x?.reason ?? ""), 160)),
    };
  }

  async queue(): Promise<QueueItem[]> {
    const r = await this.request<{ records?: any[] }>("GET", "/api/v3/queue", { pageSize: 100, includeSeries: "true", includeEpisode: "true" });
    return normalizeQueue("sonarr", r?.records ?? []);
  }

  /** Monitored episodes without a file, split into aired and not yet aired. */
  async missingEpisodes(seriesId: number, now = new Date()): Promise<{ aired: { season: number; episode: number; airDate: string | null }[]; upcoming: { season: number; episode: number; airDate: string | null }[] }> {
    const eps = (await this.request<any[]>("GET", "/api/v3/episode", { seriesId })) ?? [];
    const out = { aired: [] as { season: number; episode: number; airDate: string | null }[], upcoming: [] as { season: number; episode: number; airDate: string | null }[] };
    for (const e of eps) {
      if (!e.monitored || e.hasFile || Number(e.seasonNumber) === 0) continue;
      const x = { season: Number(e.seasonNumber), episode: Number(e.episodeNumber), airDate: e.airDateUtc ?? null };
      (x.airDate && Date.parse(x.airDate) <= now.getTime() ? out.aired : out.upcoming).push(x);
    }
    const byEp = (a: { season: number; episode: number }, b: { season: number; episode: number }) => a.season - b.season || a.episode - b.episode;
    out.aired.sort(byEp);
    out.upcoming.sort(byEp);
    return out;
  }

  async history(seriesId: number): Promise<HistoryEvent[]> {
    return normalizeHistory((await this.request<any[]>("GET", "/api/v3/history/series", { seriesId })) ?? []);
  }

  /** Sonarr's own search (TVDB through Sonarr's metadata service), in its relevance order. */
  async lookup(term: string): Promise<any[]> {
    return (await this.request<any[]>("GET", "/api/v3/series/lookup", { term })) ?? [];
  }

  /** The series as Sonarr has it (with per-season statistics), else Sonarr's lookup by TMDB id. */
  async lookupTmdb(tmdbId: number): Promise<any | null> {
    const have = ((await this.request<any[]>("GET", "/api/v3/series")) ?? []).find((x) => Number(x.tmdbId) === tmdbId);
    if (have) return have;
    return ((await this.request<any[]>("GET", "/api/v3/series/lookup", { term: `tmdb:${tmdbId}` })) ?? []).find((x) => Number(x.tmdbId) === tmdbId) ?? null;
  }

  async addTarget(anime: boolean): Promise<AddTarget> {
    const [profiles, folders, tags] = await Promise.all([
      this.request<{ id: number; name: string }[]>("GET", "/api/v3/qualityprofile"),
      this.request<{ path: string }[]>("GET", "/api/v3/rootfolder"),
      this.request<{ id: number; label: string }[]>("GET", "/api/v3/tag"),
    ]);
    return routeTarget(profiles ?? [], folders ?? [], tags ?? [], anime, { seriesType: anime ? "anime" : "standard", seasonFolder: true });
  }

  /**
   * Add a series monitoring only `seasons` (a whole-series request also monitors new seasons), or, when Sonarr
   * already has it, switch those seasons on. search=false downloads nothing (release picking); search=true searches
   * those seasons right away.
   */
  async add(tmdbId: number, seasons: number[], allSeasons: boolean, target: AddTarget, search: boolean): Promise<{ id: number; title: string; added: boolean } | null> {
    const existing = await this.seriesByTmdb(tmdbId);
    if (existing) {
      const full = await this.request<any>("GET", `/api/v3/series/${existing.id}`);
      full.monitored = true;
      for (const x of full.seasons ?? []) if (seasons.includes(Number(x.seasonNumber))) x.monitored = true;
      await this.request("PUT", `/api/v3/series/${existing.id}`, undefined, full);
      if (search) for (const n of seasons) await this.request("POST", "/api/v3/command", undefined, { name: "SeasonSearch", seriesId: existing.id, seasonNumber: n });
      return { id: existing.id, title: existing.title, added: false };
    }
    const found = ((await this.request<any[]>("GET", "/api/v3/series/lookup", { term: `tmdb:${tmdbId}` })) ?? []).find((x) => Number(x.tmdbId) === tmdbId);
    if (!found?.tvdbId) return null; // Sonarr needs a TVDB match
    const body = {
      ...found,
      qualityProfileId: target.qualityProfileId,
      rootFolderPath: target.rootFolderPath,
      seriesType: target.seriesType ?? "standard",
      seasonFolder: target.seasonFolder ?? true,
      tags: target.tags,
      monitored: true,
      monitorNewItems: allSeasons ? "all" : "none",
      seasons: (found.seasons ?? []).map((x: any) => ({ ...x, monitored: seasons.includes(Number(x.seasonNumber)) })),
      addOptions: { searchForMissingEpisodes: search, searchForCutoffUnmetEpisodes: false, ignoreEpisodesWithFiles: false, ignoreEpisodesWithoutFiles: false },
    };
    const r = await this.request<any>("POST", "/api/v3/series", undefined, body);
    return { id: Number(r.id), title: clean(r.title, 120), added: true };
  }

  /** Trigger a search for all missing monitored episodes of a series. */
  async searchSeries(seriesId: number): Promise<void> {
    await this.request("POST", "/api/v3/command", undefined, { name: "SeriesSearch", seriesId });
  }
}

export interface MovieInfo {
  id: number;
  title: string;
  monitored: boolean;
  hasFile: boolean;
  path: string;
  /** Radarr considers it released per its minimum availability. */
  isAvailable?: boolean;
  status?: string;
  minimumAvailability?: string;
  releaseDates?: { cinema: string | null; digital: string | null; physical: string | null };
}

export class RadarrClient extends JsonClient {
  constructor(opts: ClientOptions) {
    super("Radarr", opts, (key) => ({ "X-Api-Key": key }));
  }

  async movieByTmdb(tmdbId: number): Promise<MovieInfo | null> {
    const list = await this.request<any[]>("GET", "/api/v3/movie", { tmdbId });
    const m = list?.[0];
    if (!m) return null;
    return {
      id: m.id,
      title: clean(m.title, 120),
      monitored: !!m.monitored,
      hasFile: !!m.hasFile,
      path: clean(m.path, 200),
      isAvailable: m.isAvailable,
      status: m.status,
      minimumAvailability: m.minimumAvailability,
      releaseDates: { cinema: m.inCinemas ?? null, digital: m.digitalRelease ?? null, physical: m.physicalRelease ?? null },
    };
  }

  async history(movieId: number): Promise<HistoryEvent[]> {
    return normalizeHistory((await this.request<any[]>("GET", "/api/v3/history/movie", { movieId })) ?? []);
  }

  /** Live indexer search (nothing is grabbed); Radarr caches the results for about 30 minutes. */
  async rawReleases(movieId: number): Promise<any[]> {
    return (await this.request<any[]>("GET", "/api/v3/release", { movieId }, undefined, RELEASE_SEARCH_TIMEOUT_MS)) ?? [];
  }

  async grab(guid: string, indexerId: number): Promise<void> {
    await this.request("POST", "/api/v3/release", undefined, { guid, indexerId });
  }

  /** Radarr's own search (TMDB), in its relevance order. */
  async lookup(term: string): Promise<any[]> {
    return (await this.request<any[]>("GET", "/api/v3/movie/lookup", { term })) ?? [];
  }

  async lookupTmdb(tmdbId: number): Promise<any | null> {
    const have = (await this.request<any[]>("GET", "/api/v3/movie", { tmdbId }))?.[0];
    if (have) return have;
    try {
      const x = await this.request<any>("GET", "/api/v3/movie/lookup/tmdb", { tmdbId });
      return x?.tmdbId ? x : null;
    } catch (e: any) {
      if (e?.status === 404) return null;
      throw e;
    }
  }

  async addTarget(anime: boolean): Promise<AddTarget> {
    const [profiles, folders, tags] = await Promise.all([
      this.request<{ id: number; name: string }[]>("GET", "/api/v3/qualityprofile"),
      this.request<{ path: string }[]>("GET", "/api/v3/rootfolder"),
      this.request<{ id: number; label: string }[]>("GET", "/api/v3/tag"),
    ]);
    return routeTarget(profiles ?? [], folders ?? [], tags ?? [], anime, { minimumAvailability: "released" });
  }

  /** Add a movie, monitored; search=false downloads nothing (release picking). A movie Radarr already has is monitored (and searched). */
  async add(tmdbId: number, target: AddTarget, search: boolean): Promise<{ id: number; title: string; added: boolean } | null> {
    const existing = (await this.request<any[]>("GET", "/api/v3/movie", { tmdbId }))?.[0];
    if (existing) {
      if (!existing.monitored) await this.request("PUT", `/api/v3/movie/${existing.id}`, undefined, { ...existing, monitored: true });
      if (search) await this.searchMovie(existing.id);
      return { id: Number(existing.id), title: clean(existing.title, 120), added: false };
    }
    const found = await this.lookupTmdb(tmdbId);
    if (!found) return null;
    const r = await this.request<any>("POST", "/api/v3/movie", undefined, {
      ...found,
      qualityProfileId: target.qualityProfileId,
      rootFolderPath: target.rootFolderPath,
      minimumAvailability: target.minimumAvailability ?? "released",
      tags: target.tags,
      monitored: true,
      addOptions: { searchForMovie: search },
    });
    return { id: Number(r.id), title: clean(r.title, 120), added: true };
  }

  async queue(): Promise<QueueItem[]> {
    const r = await this.request<{ records?: any[] }>("GET", "/api/v3/queue", { pageSize: 100, includeMovie: "true" });
    return normalizeQueue("radarr", r?.records ?? []);
  }

  async searchMovie(movieId: number): Promise<void> {
    await this.request("POST", "/api/v3/command", undefined, { name: "MoviesSearch", movieIds: [movieId] });
  }

}
