import { clean } from "../sanitize.js";
import { JsonClient, type ClientOptions } from "./http.js";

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

export interface SeriesInfo {
  id: number;
  title: string;
  seriesType: string;
  monitored: boolean;
  episodeFileCount: number;
  episodeCount: number;
  missing: number;
  path: string;
  /** Per season: files on disk vs episodes that exist (monitored or not). */
  seasons: { season: number; downloaded: number; total: number; monitored: boolean }[];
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
      seriesType: s.seriesType,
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

  /** Live indexer search for one season (read-only; nothing is grabbed). Can take up to a minute. */
  async releases(seriesId: number, seasonNumber: number): Promise<ReleaseSummary> {
    return summarizeReleases((await this.request<any[]>("GET", "/api/v3/release", { seriesId, seasonNumber }, undefined, 90_000)) ?? []);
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

  /** Live indexer search (read-only; nothing is grabbed). Can take up to a minute. */
  async releases(movieId: number): Promise<ReleaseSummary> {
    return summarizeReleases((await this.request<any[]>("GET", "/api/v3/release", { movieId }, undefined, 90_000)) ?? []);
  }

  async queue(): Promise<QueueItem[]> {
    const r = await this.request<{ records?: any[] }>("GET", "/api/v3/queue", { pageSize: 100, includeMovie: "true" });
    return normalizeQueue("radarr", r?.records ?? []);
  }

  async searchMovie(movieId: number): Promise<void> {
    await this.request("POST", "/api/v3/command", undefined, { name: "MoviesSearch", movieIds: [movieId] });
  }

  /** Id of the Recyclarr-managed anime quality profile ("[Anime] ..."), or null if there is none. */
  async animeProfileId(): Promise<number | null> {
    const list = await this.request<{ id: number; name: string }[]>("GET", "/api/v3/qualityprofile");
    return list?.find((p) => p.name.startsWith("[Anime]"))?.id ?? null;
  }
}
