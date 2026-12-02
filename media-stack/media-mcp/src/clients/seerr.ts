import { clean, year } from "../sanitize.js";
import { JsonClient, type ClientOptions } from "./http.js";

/** Seerr media status codes. */
export const MEDIA_STATUS = { UNKNOWN: 1, PENDING: 2, PROCESSING: 3, PARTIAL: 4, AVAILABLE: 5, DELETED: 6 } as const;
export type MediaType = "movie" | "tv";
export type Availability = "available" | "partially_available" | "requested" | "not_requested";

export function availability(status: number | undefined): Availability {
  switch (status) {
    case MEDIA_STATUS.AVAILABLE:
      return "available";
    case MEDIA_STATUS.PARTIAL:
      return "partially_available";
    case MEDIA_STATUS.PENDING:
    case MEDIA_STATUS.PROCESSING:
      return "requested";
    default:
      return "not_requested";
  }
}

export interface Candidate {
  tmdbId: number;
  type: MediaType;
  title: string;
  originalTitle: string;
  year: number | null;
  anime: boolean;
  overview: string;
  status: Availability;
}

interface SeerrMediaInfo {
  status?: number;
  seasons?: { seasonNumber: number; status: number }[];
  requests?: { id: number; status: number; seasons?: { seasonNumber: number }[] }[];
}

export interface SeerrDetails {
  id: number;
  mediaType: MediaType;
  title: string;
  originalTitle: string;
  year: number | null;
  mediaInfo?: SeerrMediaInfo;
  seasons: { seasonNumber: number; episodeCount?: number }[];
  anime: boolean;
}

const isAnime = (genreIds: number[] | undefined, lang?: string, countries?: string[]): boolean =>
  !!genreIds?.includes(16) && (lang === "ja" || !!countries?.includes("JP"));

export class SeerrClient extends JsonClient {
  constructor(opts: ClientOptions) {
    super("Seerr", opts, (key) => ({ "X-Api-Key": key }));
  }

  async search(query: string, type?: MediaType, limit = 8): Promise<Candidate[]> {
    const data = await this.request<{ results?: any[] }>("GET", "/api/v1/search", { query: encodeURIComponent(query), page: 1 });
    const out: Candidate[] = [];
    for (const r of data?.results ?? []) {
      if (r.mediaType !== "movie" && r.mediaType !== "tv") continue;
      if (type && r.mediaType !== type) continue;
      out.push({
        tmdbId: Number(r.id),
        type: r.mediaType,
        title: clean(r.title ?? r.name, 120),
        originalTitle: clean(r.originalTitle ?? r.originalName, 120),
        year: year(r.releaseDate ?? r.firstAirDate),
        anime: isAnime(r.genreIds, r.originalLanguage, r.originCountry),
        overview: clean(r.overview, 200),
        status: availability(r.mediaInfo?.status),
      });
      if (out.length >= limit) break;
    }
    return out;
  }

  /** Details for one title; null when TMDB/Seerr does not know it. */
  async details(type: MediaType, tmdbId: number): Promise<SeerrDetails | null> {
    try {
      const r = await this.request<any>("GET", `/api/v1/${type}/${tmdbId}`);
      return {
        id: Number(r.id),
        mediaType: type,
        title: clean(r.title ?? r.name, 120),
        originalTitle: clean(r.originalTitle ?? r.originalName, 120),
        year: year(r.releaseDate ?? r.firstAirDate),
        mediaInfo: r.mediaInfo,
        seasons: (r.seasons ?? []).map((s: any) => ({ seasonNumber: Number(s.seasonNumber), episodeCount: s.episodeCount })),
        anime: isAnime(
          (r.genres ?? []).map((g: any) => g.id),
          r.originalLanguage,
          r.originCountry,
        ),
      };
    } catch (e: any) {
      if (e?.status === 404) return null;
      throw e;
    }
  }

  /** profileId overrides the Sonarr/Radarr quality profile (Seerr routes anime only for series, so anime movies pass it). */
  async createRequest(type: MediaType, tmdbId: number, seasons?: number[], profileId?: number): Promise<{ id: number; status: "approved" | "pending" | "other" }> {
    const r = await this.request<{ id: number; status: number }>("POST", "/api/v1/request", undefined, {
      mediaType: type,
      mediaId: tmdbId,
      ...(type === "tv" ? { seasons } : {}),
      ...(profileId ? { profileId } : {}),
    });
    return { id: r.id, status: r.status === 2 ? "approved" : r.status === 1 ? "pending" : "other" };
  }
}
