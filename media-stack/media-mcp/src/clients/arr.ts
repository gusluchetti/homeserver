import { clean, type Coerced, type Scalar } from "../sanitize.js";
import { HttpError, JsonClient, type ClientOptions } from "./http.js";
import { names, normalizeQueue, rejectionTexts } from "./releases.js";
import type { ParsedRelease, ProfileRules, PushRelease, QueueItem, RawHistory, RawNamed, RawPushResult, RawQueueRecord, RawRelease } from "./releases.js";

export { flagScore, normalizeQueue, profileFit, releaseOptions } from "./releases.js";
export type { ParsedRelease, ProfileRules, PushRelease, QueueItem, RawQueueRecord, RawRelease, ReleaseKey, ReleaseOption } from "./releases.js";

/** Radarr's interactive search hits every indexer live; list_releases answers "still searching" long before this. */
const RELEASE_SEARCH_TIMEOUT_MS = 300_000;

interface RawSeason {
  seasonNumber?: number;
  monitored?: boolean;
  statistics?: { episodeFileCount?: Coerced; episodeCount?: Coerced; totalEpisodeCount?: Coerced };
}

/** A series as Sonarr's lookup answers it; one Sonarr already has also carries its id and statistics. */
export interface RawSeries {
  id?: number;
  tmdbId?: number;
  tvdbId?: number;
  title?: string;
  originalTitle?: string;
  overview?: string;
  year?: number;
  runtime?: number;
  seriesType?: string;
  qualityProfileId?: number;
  monitored?: boolean;
  /** "all": new seasons are monitored as they are announced. */
  monitorNewItems?: string;
  genres?: string[] | null;
  /** TVDB votes. */
  ratings?: { votes?: Coerced };
  statistics?: { episodeFileCount?: Coerced; episodeCount?: Coerced };
  seasons?: RawSeason[] | null;
  alternateTitles?: { title?: string; sceneSeasonNumber?: Coerced | null; seasonNumber?: Coerced | null }[] | null;
}

/** A series from Sonarr's own library: these fields are always there. */
type RawLibrarySeries = RawSeries & { id: number; seriesType: string };

/** A movie as Radarr's lookup answers it; one Radarr already has also carries its id. */
export interface RawMovie {
  id?: number;
  tmdbId?: number;
  title?: string;
  originalTitle?: string;
  overview?: string;
  year?: number;
  monitored?: boolean;
  hasFile?: boolean;
  genres?: string[] | null;
  originalLanguage?: { name?: string } | null;
  ratings?: { tmdb?: { votes?: Coerced } | null };
  popularity?: Coerced;
}

type RawLibraryMovie = RawMovie & { id: number };

interface RawEpisode {
  seasonNumber?: number;
  episodeNumber?: number;
  monitored?: boolean;
  hasFile?: boolean;
  airDateUtc?: string | null;
}

interface RawQuality {
  name?: string | null;
  resolution?: Coerced;
}

interface RawParse {
  series?: { id?: number } | null;
  episodes?: RawEpisode[] | null;
  parsedEpisodeInfo?: { fullSeason?: boolean; quality?: { quality?: RawQuality }; languages?: RawNamed[]; releaseGroup?: string | null } | null;
  quality?: { quality?: RawQuality };
  languages?: RawNamed[] | null;
  customFormats?: RawNamed[] | null;
  customFormatScore?: Coerced | null;
}

interface RawProfileItem {
  allowed?: boolean;
  quality?: { name?: string } | null;
  items?: RawProfileItem[] | null;
}

interface RawProfile {
  items?: RawProfileItem[] | null;
  formatItems?: { format?: number; score?: Coerced | null }[] | null;
  minFormatScore?: Coerced | null;
}

interface RawField {
  name?: string;
  value?: Scalar;
}

interface RawSpec {
  implementation?: string;
  negate?: boolean;
  /** A list of named fields (API v3), or one object keyed by field name (older exports). */
  fields?: RawField[] | { value?: Scalar } | null;
}

type RawCustomFormat = { id?: number; name?: string; specifications?: RawSpec[] | null } | null;
type RawDefinition = { quality?: { name?: string } | null; minSize?: number | null; maxSize?: number | null } | null;
type RawIndexer = { name?: Coerced | null; fields?: RawField[] | null } | null;

interface IdName {
  id: number;
  name: string;
}

export interface EpisodeRef {
  season: number;
  episode: number;
  airDate: string | null;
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
  /** Per season: files on disk vs episodes that exist (monitored or not). */
  seasons: { season: number; downloaded: number; total: number; monitored: boolean }[];
  /** Other names releases go by (romaji, "2nd Season"); season -1 = every season. */
  altTitles: { title: string; season: number }[];
}

export interface MovieInfo {
  id: number;
  title: string;
  monitored: boolean;
  hasFile: boolean;
}

/** What Sonarr and Radarr share: the API key header, and where a new title goes. */
abstract class ArrClient extends JsonClient {
  constructor(service: string, opts: ClientOptions) {
    super(service, opts, (key) => ({ "X-Api-Key": key }));
  }

  protected async routeTarget(anime: boolean, extra: Partial<AddTarget>): Promise<AddTarget> {
    const [profiles, folders, tags] = await Promise.all([
      this.list<IdName>("/api/v3/qualityprofile"),
      this.list<{ path: string }>("/api/v3/rootfolder"),
      this.list<{ id: number; label: string }>("/api/v3/tag"),
    ]);
    const isAnime = (p: IdName) => p.name.startsWith("[Anime]");
    const standard = profiles.find((p) => p.name === "Standard");
    const profile = anime ? (profiles.find(isAnime) ?? standard) : (standard ?? profiles.find((p) => !isAnime(p)));
    if (!profile || !folders[0]) throw new HttpError("Sonarr/Radarr", 0, "Sonarr/Radarr has no quality profile or root folder set up");
    const animeTag = tags.find((t) => t.label === "anime")?.id;
    return { qualityProfileId: profile.id, rootFolderPath: folders[0].path, tags: anime && animeTag ? [animeTag] : [], ...extra };
  }
}

function allowedQualities(p: RawProfile | null): Set<string> {
  const allowed = new Set<string>();
  for (const item of p?.items ?? []) {
    if (!item.allowed) continue;
    if (item.quality?.name) allowed.add(item.quality.name);
    for (const sub of item.items ?? []) if (sub.quality?.name) allowed.add(sub.quality.name);
  }
  return allowed;
}

const flagValue = (x: RawSpec) => Number(Array.isArray(x.fields) ? x.fields.find((f) => f.name === "value")?.value : x.fields?.value) || 0;

/** Custom formats the profile scores that consist only of (non-negated) indexer-flag conditions. */
function flagScores(p: RawProfile | null, formats: RawCustomFormat[]): ProfileRules["flagScores"] {
  const scoreOf = new Map((p?.formatItems ?? []).map((f): [number, number] => [Number(f.format), Number(f.score ?? 0)]));
  const out: ProfileRules["flagScores"] = [];
  for (const cf of formats) {
    const specs = cf?.specifications ?? [];
    const score = scoreOf.get(Number(cf?.id)) ?? 0;
    if (!cf || !score || !specs.length || !specs.every((x) => x.implementation === "IndexerFlagSpecification" && !x.negate)) continue;
    out.push({ mask: specs.reduce((m, x) => m | flagValue(x), 0), score, name: clean(cf.name, 40) });
  }
  return out;
}

function minSeeders(indexers: RawIndexer[]): ProfileRules["minSeeders"] {
  const out: ProfileRules["minSeeders"] = new Map();
  for (const i of indexers) {
    const v = (i?.fields ?? []).find((f) => f.name === "minimumSeeders")?.value;
    // Indexers synced from Prowlarr are named "<Prowlarr name> (Prowlarr)".
    if (i && v !== undefined && v !== null) out.set(String(i.name ?? "").replace(/\s*\(Prowlarr\)$/, ""), Number(v));
  }
  return out;
}

export class SonarrClient extends ArrClient {
  constructor(opts: ClientOptions) {
    super("Sonarr", opts);
  }

  /** Sonarr's /series ignores ?tmdbId= (only tvdbId is filterable), so filter the list ourselves. */
  private async librarySeries(tmdbId: number): Promise<RawLibrarySeries | undefined> {
    return (await this.list<RawLibrarySeries>("/api/v3/series")).find((x) => Number(x.tmdbId) === tmdbId);
  }

  private async lookupByTmdb(tmdbId: number): Promise<RawSeries | undefined> {
    return (await this.lookup(`tmdb:${tmdbId}`)).find((x) => Number(x.tmdbId) === tmdbId);
  }

  async seriesByTmdb(tmdbId: number): Promise<SeriesInfo | null> {
    const s = await this.librarySeries(tmdbId);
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
      seasons: (s.seasons ?? []).map((x) => ({
        season: Number(x.seasonNumber),
        downloaded: Number(x.statistics?.episodeFileCount ?? 0),
        total: Number(x.statistics?.totalEpisodeCount ?? x.statistics?.episodeCount ?? 0),
        monitored: !!x.monitored,
      })),
      altTitles: (s.alternateTitles ?? []).map((a) => ({ title: clean(a.title, 120), season: Number(a.sceneSeasonNumber ?? a.seasonNumber ?? -1) })).filter((a) => a.title),
    };
  }

  /** Run a release name through Sonarr's parser (local, fast): series match, episodes, quality, custom formats. */
  async parse(title: string): Promise<ParsedRelease> {
    const r = (await this.request<RawParse | null>("GET", "/api/v3/parse", { query: { title } })) ?? {};
    const info = r.parsedEpisodeInfo ?? {};
    const q = info.quality?.quality ?? r.quality?.quality ?? {};
    return {
      seriesId: r.series?.id ?? null,
      fullSeason: !!info.fullSeason,
      episodes: (r.episodes ?? []).map((e) => ({ season: Number(e.seasonNumber), episode: Number(e.episodeNumber) })),
      quality: clean(q.name, 30),
      resolution: Number(q.resolution ?? 0),
      languages: names(r.languages ?? info.languages, 30),
      customFormats: names(r.customFormats, 40),
      score: Number(r.customFormatScore ?? 0),
      group: info.releaseGroup ? clean(info.releaseGroup, 40) : null,
    };
  }

  async profileRules(profileId: number): Promise<ProfileRules> {
    const [p, formats, definitions, indexers] = await Promise.all([
      this.request<RawProfile | null>("GET", `/api/v3/qualityprofile/${profileId}`),
      this.list<RawCustomFormat>("/api/v3/customformat").catch(() => []),
      this.list<RawDefinition>("/api/v3/qualitydefinition").catch(() => []),
      this.list<RawIndexer>("/api/v3/indexer").catch(() => []),
    ]);
    const sizes: ProfileRules["sizes"] = new Map();
    for (const d of definitions) if (d?.quality?.name) sizes.set(clean(d.quality.name, 30), { min: Number(d.minSize) || 0, max: Number(d.maxSize) || null });
    return { allowed: allowedQualities(p), minScore: Number(p?.minFormatScore ?? 0), flagScores: flagScores(p, formats), sizes, minSeeders: minSeeders(indexers) };
  }

  /**
   * Hand a release found outside Sonarr to it; Sonarr checks it against the profile and grabs it only if it fits.
   * Sonarr answers "approved" even when sending it to the download client then fails (a bad link), so `sent` is
   * whether a new "grabbed" event for it shows up in the series' history.
   */
  async push(r: PushRelease): Promise<{ approved: boolean; sent: boolean; rejections: string[] }> {
    const grabbed = async () => (await this.list<RawHistory>("/api/v3/history/series", { query: { seriesId: r.seriesId } })).filter((e) => e.eventType === "grabbed");
    const before = new Set((await grabbed()).map((e) => e.id));
    const out = await this.request<RawPushResult | RawPushResult[] | null>("POST", "/api/v3/release/push", {
      body: {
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
      },
    });
    const d = (Array.isArray(out) ? out : [out])[0] ?? {};
    const approved = !!d.approved;
    // Sonarr sends the release before answering the push, so its grab is already in the history.
    const sent = approved && (await grabbed()).some((e) => !before.has(e.id) && e.sourceTitle === r.title);
    return { approved, sent, rejections: rejectionTexts(d.rejections, 160) };
  }

  async queue(): Promise<QueueItem[]> {
    const r = await this.request<{ records?: RawQueueRecord[] } | null>("GET", "/api/v3/queue", { query: { pageSize: 100, includeSeries: "true", includeEpisode: "true" } });
    return normalizeQueue("sonarr", r?.records ?? []);
  }

  /** Monitored episodes without a file, split into aired and not yet aired. */
  async missingEpisodes(seriesId: number, now = new Date()): Promise<{ aired: EpisodeRef[]; upcoming: EpisodeRef[] }> {
    const out: { aired: EpisodeRef[]; upcoming: EpisodeRef[] } = { aired: [], upcoming: [] };
    for (const e of await this.list<RawEpisode>("/api/v3/episode", { query: { seriesId } })) {
      if (!e.monitored || e.hasFile || Number(e.seasonNumber) === 0) continue;
      const x = { season: Number(e.seasonNumber), episode: Number(e.episodeNumber), airDate: e.airDateUtc ?? null };
      (x.airDate && Date.parse(x.airDate) <= now.getTime() ? out.aired : out.upcoming).push(x);
    }
    const byEp = (a: EpisodeRef, b: EpisodeRef) => a.season - b.season || a.episode - b.episode;
    out.aired.sort(byEp);
    out.upcoming.sort(byEp);
    return out;
  }

  /** Sonarr's own search (TVDB through Sonarr's metadata service), in its relevance order. */
  lookup(term: string): Promise<RawSeries[]> {
    return this.list<RawSeries>("/api/v3/series/lookup", { query: { term } });
  }

  /** The series as Sonarr has it (with per-season statistics), else Sonarr's lookup by TMDB id. */
  async lookupTmdb(tmdbId: number): Promise<RawSeries | null> {
    return (await this.librarySeries(tmdbId)) ?? (await this.lookupByTmdb(tmdbId)) ?? null;
  }

  addTarget(anime: boolean): Promise<AddTarget> {
    return this.routeTarget(anime, { seriesType: anime ? "anime" : "standard", seasonFolder: true });
  }

  /**
   * Add a series monitoring only `seasons` (a whole-series request also monitors new seasons), or, when Sonarr
   * already has it, switch those seasons on (a whole-series request also switches new seasons on). search=false downloads nothing (release picking); search=true searches
   * those seasons right away.
   */
  async add(o: { tmdbId: number; seasons: number[]; allSeasons: boolean; target: AddTarget; search: boolean }): Promise<{ id: number; title: string; added: boolean } | null> {
    const { tmdbId, seasons, target, search } = o;
    const existing = await this.seriesByTmdb(tmdbId);
    if (existing) {
      const full = await this.request<RawSeries>("GET", `/api/v3/series/${existing.id}`);
      full.monitored = true;
      if (o.allSeasons) full.monitorNewItems = "all";
      for (const x of full.seasons ?? []) if (seasons.includes(Number(x.seasonNumber))) x.monitored = true;
      await this.request("PUT", `/api/v3/series/${existing.id}`, { body: full });
      if (search) for (const n of seasons) await this.request("POST", "/api/v3/command", { body: { name: "SeasonSearch", seriesId: existing.id, seasonNumber: n } });
      return { id: existing.id, title: existing.title, added: false };
    }
    const found = await this.lookupByTmdb(tmdbId);
    if (!found?.tvdbId) return null; // Sonarr needs a TVDB match
    const body = {
      ...found,
      qualityProfileId: target.qualityProfileId,
      rootFolderPath: target.rootFolderPath,
      seriesType: target.seriesType ?? "standard",
      seasonFolder: target.seasonFolder ?? true,
      tags: target.tags,
      monitored: true,
      monitorNewItems: o.allSeasons ? "all" : "none",
      seasons: (found.seasons ?? []).map((x) => ({ ...x, monitored: seasons.includes(Number(x.seasonNumber)) })),
      addOptions: { searchForMissingEpisodes: search, searchForCutoffUnmetEpisodes: false, ignoreEpisodesWithFiles: false, ignoreEpisodesWithoutFiles: false },
    };
    const r = await this.request<RawSeries>("POST", "/api/v3/series", { body });
    return { id: Number(r.id), title: clean(r.title, 120), added: true };
  }

  /** Trigger a search for all missing monitored episodes of a series. */
  async searchSeries(seriesId: number): Promise<void> {
    await this.request("POST", "/api/v3/command", { body: { name: "SeriesSearch", seriesId } });
  }
}

export class RadarrClient extends ArrClient {
  constructor(opts: ClientOptions) {
    super("Radarr", opts);
  }

  private async libraryMovie(tmdbId: number): Promise<RawLibraryMovie | undefined> {
    return (await this.request<RawLibraryMovie[] | null>("GET", "/api/v3/movie", { query: { tmdbId } }))?.[0];
  }

  async movieByTmdb(tmdbId: number): Promise<MovieInfo | null> {
    const m = await this.libraryMovie(tmdbId);
    return m ? { id: m.id, title: clean(m.title, 120), monitored: !!m.monitored, hasFile: !!m.hasFile } : null;
  }

  /** Live indexer search (nothing is grabbed); Radarr caches the results for about 30 minutes. */
  rawReleases(movieId: number): Promise<RawRelease[]> {
    return this.list<RawRelease>("/api/v3/release", { query: { movieId }, timeoutMs: RELEASE_SEARCH_TIMEOUT_MS });
  }

  async grab(guid: string, indexerId: number): Promise<void> {
    await this.request("POST", "/api/v3/release", { body: { guid, indexerId } });
  }

  /** Radarr's own search (TMDB), in its relevance order. */
  lookup(term: string): Promise<RawMovie[]> {
    return this.list<RawMovie>("/api/v3/movie/lookup", { query: { term } });
  }

  async lookupTmdb(tmdbId: number): Promise<RawMovie | null> {
    const have = await this.libraryMovie(tmdbId);
    if (have) return have;
    try {
      const x = await this.request<RawMovie | null>("GET", "/api/v3/movie/lookup/tmdb", { query: { tmdbId } });
      return x?.tmdbId ? x : null;
    } catch (e) {
      if (e instanceof HttpError && e.status === 404) return null;
      throw e;
    }
  }

  addTarget(anime: boolean): Promise<AddTarget> {
    return this.routeTarget(anime, { minimumAvailability: "released" });
  }

  /** Add a movie, monitored; search=false downloads nothing (release picking). A movie Radarr already has is monitored (and searched). */
  async add(tmdbId: number, target: AddTarget, search: boolean): Promise<{ id: number; title: string; added: boolean } | null> {
    const existing = await this.libraryMovie(tmdbId);
    if (existing) {
      if (!existing.monitored) await this.request("PUT", `/api/v3/movie/${existing.id}`, { body: { ...existing, monitored: true } });
      if (search) await this.searchMovie(existing.id);
      return { id: existing.id, title: clean(existing.title, 120), added: false };
    }
    const found = await this.lookupTmdb(tmdbId);
    if (!found) return null;
    const r = await this.request<RawMovie>("POST", "/api/v3/movie", {
      body: {
        ...found,
        qualityProfileId: target.qualityProfileId,
        rootFolderPath: target.rootFolderPath,
        minimumAvailability: target.minimumAvailability ?? "released",
        tags: target.tags,
        monitored: true,
        addOptions: { searchForMovie: search },
      },
    });
    return { id: Number(r.id), title: clean(r.title, 120), added: true };
  }

  async queue(): Promise<QueueItem[]> {
    const r = await this.request<{ records?: RawQueueRecord[] } | null>("GET", "/api/v3/queue", { query: { pageSize: 100, includeMovie: "true" } });
    return normalizeQueue("radarr", r?.records ?? []);
  }

  async searchMovie(movieId: number): Promise<void> {
    await this.request("POST", "/api/v3/command", { body: { name: "MoviesSearch", movieIds: [movieId] } });
  }
}
