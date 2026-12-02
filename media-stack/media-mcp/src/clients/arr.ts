import { clean } from "../sanitize.js";
import { JsonClient, type ClientOptions } from "./http.js";

export interface QueueItem {
  source: "sonarr" | "radarr";
  title: string;
  release: string;
  progressPct: number;
  eta: string | null;
  status: string;
  warning: string | null;
  seriesId?: number;
  movieId?: number;
}

function normalizeQueue(source: "sonarr" | "radarr", records: any[]): QueueItem[] {
  return records.map((q) => {
    const size = Number(q.size) || 0;
    const left = Number(q.sizeleft) || 0;
    const msgs: string[] = [
      ...(q.errorMessage ? [String(q.errorMessage)] : []),
      ...((q.statusMessages ?? []).flatMap((m: any) => m.messages ?? []) as string[]),
    ];
    const title = source === "sonarr" ? (q.series?.title ?? q.title) : (q.movie?.title ?? q.title);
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
}

export class RadarrClient extends JsonClient {
  constructor(opts: ClientOptions) {
    super("Radarr", opts, (key) => ({ "X-Api-Key": key }));
  }

  async movieByTmdb(tmdbId: number): Promise<MovieInfo | null> {
    const list = await this.request<any[]>("GET", "/api/v3/movie", { tmdbId });
    const m = list?.[0];
    if (!m) return null;
    return { id: m.id, title: clean(m.title, 120), monitored: !!m.monitored, hasFile: !!m.hasFile, path: clean(m.path, 200) };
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
