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
 * Read-only Prowlarr searches. Music: releases under an artist's former name. TV: the quick release search
 * (one query to every indexer, a few seconds, instead of Sonarr's per-episode anime searches).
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
      magnetUrl: x.magnetUrl ?? null,
      downloadUrl: x.downloadUrl ?? null,
      publishDate: x.publishDate ?? null,
    }));
  }

  /** One free-text query in TV + anime categories. Links stay server-side (Prowlarr download links carry its API key). Prowlarr answers when its slowest indexer does; private trackers queue queries (BakaBT: one every 2 s), hence the margin under the 45 s an MCP call may take. */
  async searchTv(query: string, timeoutMs = 35_000): Promise<TvRelease[]> {
    const r = (await this.request<any[]>("GET", "/api/v1/search?categories=5000&categories=5070", { query, type: "search", limit: 100 }, undefined, timeoutMs)) ?? [];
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
        magnetUrl: x.magnetUrl ?? null,
        downloadUrl: x.downloadUrl ?? null,
        publishDate: x.publishDate ?? null,
        ageDays: x.age !== undefined ? Number(x.age) : null,
        indexerFlags: sonarrFlags(x.indexerFlags),
      }));
  }
}
