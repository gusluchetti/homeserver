import { clean } from "../sanitize.js";
import { JsonClient, type ClientOptions } from "./http.js";

export interface RecentItem {
  type: "Movie" | "Series";
  title: string;
  detail: string;
  added: string;
}

export interface Session {
  user: string;
  device: string;
  client: string;
  playing: string;
  paused: boolean;
}

export class JellyfinClient extends JsonClient {
  constructor(opts: ClientOptions) {
    super("Jellyfin", opts, (key) => ({ Authorization: `MediaBrowser Token="${key}"` }));
  }

  /** Latest additions: movies, and episodes grouped by show. */
  async recentlyAdded(limit: number): Promise<RecentItem[]> {
    const r = await this.request<{ Items?: any[] }>("GET", "/Items", {
      Recursive: "true",
      SortBy: "DateCreated",
      SortOrder: "Descending",
      IncludeItemTypes: "Movie,Episode",
      Fields: "DateCreated",
      Limit: Math.min(200, limit * 8),
    });
    const out: RecentItem[] = [];
    const shows = new Map<string, { item: RecentItem; n: number; latest: string }>();
    for (const i of r?.Items ?? []) {
      if (i.Type === "Movie") {
        if (out.length >= limit) continue;
        out.push({ type: "Movie", title: clean(i.Name, 120), detail: i.ProductionYear ? String(i.ProductionYear) : "", added: i.DateCreated ?? "" });
        continue;
      }
      const show = clean(i.SeriesName ?? i.Name, 120);
      const g = shows.get(show);
      if (g) {
        g.n += 1;
        g.item.detail = `${g.n} new episodes (latest ${g.latest})`;
      } else if (out.length < limit) {
        // Items arrive newest first, so the first episode seen is the latest one.
        const latest = `S${String(i.ParentIndexNumber ?? 0).padStart(2, "0")}E${String(i.IndexNumber ?? 0).padStart(2, "0")}`;
        const item: RecentItem = { type: "Series", title: show, detail: `1 new episode (${latest})`, added: i.DateCreated ?? "" };
        shows.set(show, { item, n: 1, latest });
        out.push(item);
      }
    }
    return out;
  }

  async nowPlaying(): Promise<Session[]> {
    const s = await this.request<any[]>("GET", "/Sessions");
    return (s ?? [])
      .filter((x) => x.NowPlayingItem)
      .map((x) => ({
        user: clean(x.UserName, 60),
        device: clean(x.DeviceName, 60),
        client: clean(x.Client, 40),
        playing: clean(x.NowPlayingItem.SeriesName ? `${x.NowPlayingItem.SeriesName} - ${x.NowPlayingItem.Name}` : x.NowPlayingItem.Name, 160),
        paused: !!x.PlayState?.IsPaused,
      }));
  }

  /**
   * Is this title in the Jellyfin library? Jellyfin's provider-id filter is unreliable (and anime libraries often
   * carry only AniList/AniDB ids), so search by title and match on the TMDB id when present, otherwise on a
   * normalised title plus production year (+/- 1).
   */
  async findInLibrary(
    type: "movie" | "tv",
    q: { tmdbId: number; titles: string[]; year: number | null },
  ): Promise<{ inLibrary: boolean; episodes?: number; matchedBy?: "tmdb" | "title" }> {
    const norm = (t: string) => t.toLowerCase().normalize("NFKD").replace(/[^\p{L}\p{N}]+/gu, "");
    const wanted = new Set(q.titles.filter(Boolean).map(norm));
    const seen = new Map<string, any>();
    for (const term of [...new Set(q.titles.filter(Boolean))].slice(0, 2)) {
      const r = await this.request<{ Items?: any[] }>("GET", "/Items", {
        Recursive: "true",
        SearchTerm: term,
        IncludeItemTypes: type === "movie" ? "Movie" : "Series",
        Fields: "ProviderIds,ProductionYear",
        Limit: 20,
      });
      for (const i of r?.Items ?? []) seen.set(i.Id, i);
    }
    const items = [...seen.values()];
    let matchedBy: "tmdb" | "title" = "tmdb";
    let item = items.find((i) => String(i.ProviderIds?.Tmdb ?? "") === String(q.tmdbId));
    if (!item) {
      matchedBy = "title";
      item = items.find(
        (i) =>
          wanted.has(norm(String(i.Name ?? ""))) &&
          !i.ProviderIds?.Tmdb &&
          (q.year === null || !i.ProductionYear || Math.abs(Number(i.ProductionYear) - q.year) <= 1),
      );
    }
    if (!item) return { inLibrary: false };
    if (type === "movie") return { inLibrary: true, matchedBy };
    const eps = await this.request<{ TotalRecordCount?: number }>("GET", "/Items", {
      Recursive: "true",
      ParentId: item.Id,
      IncludeItemTypes: "Episode",
      Limit: 0,
    });
    return { inLibrary: true, episodes: Number(eps?.TotalRecordCount ?? 0), matchedBy };
  }
}
