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
      }));
  }
}
