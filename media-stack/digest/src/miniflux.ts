/** Minimal Miniflux API client (https://miniflux.app/docs/api.html). */

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface Category {
  id: number;
  title: string;
}

export interface Entry {
  id: number;
  // Only `id` is guaranteed; the rest is read defensively.
  title?: string;
  url?: string;
  comments_url?: string;
  published_at?: string;
  content?: string;
  feed?: { title?: string };
}

export interface EntryPage {
  total: number;
  entries: Entry[];
}

export class Miniflux {
  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
    private readonly fetchImpl: FetchLike = fetch,
  ) {}

  private async get<T>(path: string, query: Record<string, string | number> = {}): Promise<T> {
    const url = new URL(this.baseUrl + path);
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, String(v));
    let res: Response;
    try {
      res = await this.fetchImpl(url, { headers: { "X-Auth-Token": this.apiKey, Accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
    } catch {
      throw new Error("Miniflux unreachable");
    }
    if (!res.ok) throw new Error(`Miniflux returned HTTP ${res.status}`);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the one place Miniflux JSON becomes a declared type
    return (await res.json()) as T;
  }

  categories(): Promise<Category[]> {
    return this.get<Category[]>("/v1/categories");
  }

  /** Highest entry id stored so far (0 when empty). Entry ids only grow, so they mark "seen up to here". */
  async latestEntryId(): Promise<number> {
    const page = await this.get<EntryPage>("/v1/entries", { order: "id", direction: "desc", limit: 1 });
    return page.entries[0]?.id ?? 0;
  }

  /**
   * Entries of one category stored after afterId and up to upToId, newest first.
   * publishedAfter (epoch seconds) drops old posts a newly added feed brings in with fresh ids.
   */
  categoryEntries(categoryId: number, opts: { afterId: number; upToId: number; publishedAfter: number; limit: number }): Promise<EntryPage> {
    return this.get<EntryPage>(`/v1/categories/${categoryId}/entries`, {
      after_entry_id: opts.afterId,
      before_entry_id: opts.upToId + 1,
      published_after: opts.publishedAfter,
      order: "published_at",
      direction: "desc",
      limit: opts.limit,
    });
  }
}
