import { clean } from "../sanitize.js";
import type { RadarrClient, SonarrClient } from "./arr.js";

export type MediaType = "movie" | "tv";

/** A search result. Series come from Sonarr's lookup (TVDB data, Sonarr's own season numbers), movies from Radarr's (TMDB). */
export interface Candidate {
  tmdbId: number;
  type: MediaType;
  title: string;
  originalTitle: string;
  year: number | null;
  anime: boolean;
  overview: string;
  /** Already added to Sonarr/Radarr (requested), whether or not anything is downloaded. */
  tracked: boolean;
  /** Series only: regular season numbers, as Sonarr numbers them. */
  seasons?: number[];
}

/** One title, resolved by TMDB id. */
export interface TitleDetails {
  tmdbId: number;
  mediaType: MediaType;
  title: string;
  originalTitle: string;
  year: number | null;
  anime: boolean;
  seasons: { seasonNumber: number; episodeCount?: number }[];
}

const yearOf = (x: any): number | null => (Number(x?.year) > 0 ? Number(x.year) : null);

/** Sonarr marks anime with the "Anime" genre; for movies, Japanese animation is treated as anime. */
const animeSeries = (x: any) => (x?.genres ?? []).includes("Anime") || x?.seriesType === "anime";
const animeMovie = (x: any) => (x?.genres ?? []).includes("Animation") && x?.originalLanguage?.name === "Japanese";

function toCandidate(type: MediaType, x: any): Candidate {
  return {
    tmdbId: Number(x.tmdbId),
    type,
    title: clean(x.title, 120),
    originalTitle: clean(x.originalTitle ?? x.title, 120),
    year: yearOf(x),
    anime: type === "tv" ? animeSeries(x) : animeMovie(x),
    overview: clean(x.overview, 200),
    tracked: Number(x.id) > 0,
    ...(type === "tv" ? { seasons: (x.seasons ?? []).map((s: any) => Number(s.seasonNumber)).filter((n: number) => n > 0).sort((a: number, b: number) => a - b) } : {}),
  };
}

function toDetails(type: MediaType, x: any): TitleDetails {
  return {
    tmdbId: Number(x.tmdbId),
    mediaType: type,
    title: clean(x.title, 120),
    originalTitle: clean(x.originalTitle ?? x.title, 120),
    year: yearOf(x),
    anime: type === "tv" ? animeSeries(x) : animeMovie(x),
    seasons: (x.seasons ?? []).map((s: any) => ({
      seasonNumber: Number(s.seasonNumber),
      ...(s.statistics?.totalEpisodeCount ? { episodeCount: Number(s.statistics.totalEpisodeCount) } : {}),
    })),
  };
}

/** Title search and lookup through Sonarr and Radarr; no separate request manager. */
export class Catalog {
  constructor(
    private readonly sonarr: SonarrClient,
    private readonly radarr: RadarrClient,
  ) {}

  /**
   * Sonarr and Radarr each rank by relevance only, so a query like "spirited away" puts obscure series first. Both
   * lists are merged by how well known each title is: series by TVDB votes (scaled down ~30x to TMDB's range),
   * movies by TMDB votes, or popularity for new releases that have no votes yet. Ties keep the lookup order.
   * Titles without a TMDB id are skipped: tools address titles by TMDB id.
   */
  async search(query: string, type?: MediaType, limit = 8): Promise<Candidate[]> {
    const [tv, movies] = await Promise.all([
      type === "movie" ? [] : this.sonarr.lookup(query),
      type === "tv" ? [] : this.radarr.lookup(query),
    ]);
    const scored = [
      ...tv.filter((x) => Number(x.tmdbId) > 0).map((x, i) => ({ c: toCandidate("tv", x), score: Number(x.ratings?.votes ?? 0) / 30, i })),
      ...movies.filter((x) => Number(x.tmdbId) > 0).map((x, i) => ({ c: toCandidate("movie", x), score: Math.max(Number(x.ratings?.tmdb?.votes ?? 0), Number(x.popularity ?? 0) * 50), i })),
    ];
    return scored.sort((a, b) => b.score - a.score || a.i - b.i).slice(0, limit).map((x) => x.c);
  }

  /** null when Sonarr/Radarr know no such title. */
  async details(type: MediaType, tmdbId: number): Promise<TitleDetails | null> {
    const x = type === "tv" ? await this.sonarr.lookupTmdb(tmdbId) : await this.radarr.lookupTmdb(tmdbId);
    return x ? toDetails(type, x) : null;
  }
}
