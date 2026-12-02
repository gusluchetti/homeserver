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

/** Read-only Prowlarr search (music categories). Used only to find releases under an artist's former name. */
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
}
