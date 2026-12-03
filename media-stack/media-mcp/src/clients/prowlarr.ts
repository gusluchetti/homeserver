import { JsonClient, type ClientOptions } from "./http.js";

export interface IndexerRelease {
  title: string;
  seeders: number;
  size: number;
  indexer: string;
  magnetUrl: string | null;
  downloadUrl: string | null;
  publishDate: string | null;
}

export interface TvRelease extends IndexerRelease {
  guid: string;
  indexerId: number;
  leechers: number | null;
  ageDays: number | null;
  /** Indexer flags as Sonarr numbers them (1 freeleech, 2 halfleech, ...); public trackers all report freeleech. */
  indexerFlags: number;
}

/** Prowlarr's flag names to Sonarr's IndexerFlags bits. */
const SONARR_FLAG_BITS: Record<string, number> = { freeleech: 1, halfleech: 2, doubleupload: 4, internal: 8, scene: 16, freeleech75: 32, freeleech25: 64, nuked: 128 };
export function sonarrFlags(flags: unknown): number {
  let out = 0;
  for (const f of Array.isArray(flags) ? flags : []) out |= SONARR_FLAG_BITS[String(typeof f === "object" && f ? ((f as any).name ?? "") : f).toLowerCase().replace(/^g_|[^a-z0-9]/g, "")] ?? 0;
  return out;
}

/**
 * A release's links as Sonarr/Radarr/Lidarr's push expects them. Prowlarr puts its own proxied download link
 * (http://prowlarr/…/download) in magnetUrl for indexers that hand out magnets; pushed as a magnet link it is refused
 * ("Magnet links must start with 'magnet:'"), so only a real magnet stays a magnet and anything else is a download link.
 */
export function torrentLinks(x: { magnetUrl?: unknown; downloadUrl?: unknown }): { magnetUrl: string | null; downloadUrl: string | null } {
  const m = typeof x.magnetUrl === "string" && x.magnetUrl ? x.magnetUrl : null;
  const d = typeof x.downloadUrl === "string" && x.downloadUrl ? x.downloadUrl : null;
  const magnet = m?.startsWith("magnet:") ? m : null;
  return { magnetUrl: magnet, downloadUrl: d ?? (magnet ? null : m) };
}

/**
 * Read-only Prowlarr searches. Music: releases under an artist's former name. TV: the release search behind
 * list_releases (a few text queries per indexer, instead of Sonarr's per-episode anime searches).
 */
export class ProwlarrClient extends JsonClient {
  constructor(opts: ClientOptions) {
    super("Prowlarr", opts, (key) => ({ "X-Api-Key": key }));
  }

  async searchMusic(query: string): Promise<IndexerRelease[]> {
    const r = (await this.request<any[]>("GET", "/api/v1/search", { query, categories: 3000, type: "search" }, undefined, 90_000)) ?? [];
    return r.map((x) => ({
      title: String(x.title ?? ""),
      seeders: Number(x.seeders ?? 0),
      size: Number(x.size ?? 0),
      indexer: String(x.indexer ?? ""),
      ...torrentLinks(x),
      publishDate: x.publishDate ?? null,
    }));
  }

  /** Enabled torrent indexers. A search asks each one on its own: Prowlarr answers a query when its slowest indexer does, so one slow indexer would otherwise cost every result. */
  async torrentIndexers(): Promise<{ id: number; name: string }[]> {
    const r = (await this.request<any[]>("GET", "/api/v1/indexer")) ?? [];
    return r.filter((x) => x?.enable && x.protocol === "torrent").map((x) => ({ id: Number(x.id), name: String(x.name ?? "") }));
  }

  /** One free-text query in TV + anime categories, on one indexer or (no indexerId) all of them. Links stay server-side (Prowlarr download links carry its API key). */
  async searchTv(query: string, timeoutMs: number, indexerId?: number): Promise<TvRelease[]> {
    const r = (await this.request<any[]>("GET", "/api/v1/search?categories=5000&categories=5070", { query, type: "search", limit: 100, indexerIds: indexerId }, undefined, timeoutMs)) ?? [];
    return r
      .filter((x) => x?.protocol === "torrent" && (x.magnetUrl || x.downloadUrl))
      .map((x) => ({
        guid: String(x.guid ?? x.infoUrl ?? x.title),
        indexerId: Number(x.indexerId ?? 0),
        title: String(x.title ?? ""),
        seeders: Number(x.seeders ?? 0),
        leechers: x.leechers ?? null,
        size: Number(x.size ?? 0),
        indexer: String(x.indexer ?? ""),
        ...torrentLinks(x),
        publishDate: x.publishDate ?? null,
        ageDays: x.age !== undefined ? Number(x.age) : null,
        indexerFlags: sonarrFlags(x.indexerFlags),
      }));
  }
}
