import { clean, foldTitle, type Coerced } from "../sanitize.js";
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

export interface LibraryMatch {
  inLibrary: boolean;
  episodes?: number;
  /** Episodes present per season (series only). */
  seasons?: { season: number; episodes: number }[];
  matchedBy?: "tmdb" | "title";
}

export interface WatchItem {
  kind: "next" | "resume";
  show: string | null;
  title: string;
  episode: string | null;
  progressPct: number | null;
}

export interface WatchTarget {
  id: string;
  type: "Movie" | "Series";
  title: string;
  year: number | null;
}

export type LibraryKind = "movies" | "tv" | "music";
export type LibraryRow =
  | { title: string; year: number | null; watched: boolean }
  | { title: string; year: number | null; episodes: number; seasons: string; unwatched: number }
  | { artist: string; album: string; year: number | null; tracks: number };

/** A Jellyfin BaseItemDto: the fields read here. */
interface RawItem {
  Id?: string;
  Name?: Coerced | null;
  Type?: string;
  SeriesId?: string;
  SeriesName?: string | null;
  AlbumId?: string | null;
  AlbumArtist?: string | null;
  AlbumArtists?: { Name?: string | null }[] | null;
  ParentIndexNumber?: Coerced | null;
  IndexNumber?: Coerced | null;
  ProductionYear?: number | null;
  DateCreated?: string | null;
  UserData?: { PlayedPercentage?: number | null; Played?: boolean } | null;
  ProviderIds?: { Tmdb?: Coerced | null } | null;
}

type RawItems<T = RawItem> = { Items?: T[]; TotalRecordCount?: Coerced } | null;

interface RawUser {
  Id?: string;
  Name?: string;
  Policy?: { IsAdministrator?: boolean } | null;
}

interface RawSession {
  UserName?: string | null;
  DeviceName?: string | null;
  Client?: string | null;
  NowPlayingItem?: RawItem | null;
  PlayState?: { IsPaused?: boolean } | null;
}

const epCode = (i: RawItem) => `S${String(i.ParentIndexNumber ?? 0).padStart(2, "0")}E${String(i.IndexNumber ?? 0).padStart(2, "0")}`;

export class JellyfinClient extends JsonClient {
  private userId: string | null = null;

  /** `user`: Jellyfin user whose watch state the play-state tools use (default: the first administrator). */
  constructor(opts: ClientOptions, private readonly user?: string) {
    super("Jellyfin", opts, (key) => ({ Authorization: `MediaBrowser Token="${key}"` }));
  }

  async resolveUser(): Promise<{ id: string; name: string }> {
    const users = await this.list<RawUser>("/Users");
    const name = this.user;
    const u = name ? users.find((x) => String(x.Name).toLowerCase() === name.toLowerCase()) : (users.find((x) => x.Policy?.IsAdministrator) ?? users[0]);
    if (!u) throw new Error(name ? `Jellyfin user "${name}" not found` : "Jellyfin has no users");
    this.userId = String(u.Id);
    return { id: this.userId, name: clean(u.Name, 60) };
  }

  private async uid(): Promise<string> {
    return this.userId ?? (await this.resolveUser()).id;
  }

  /** In-progress items (resume) and the next unwatched episode of each show being watched. */
  async upNext(limit: number): Promise<WatchItem[]> {
    const userId = await this.uid();
    const [resume, next] = await Promise.all([
      this.request<RawItems>("GET", "/UserItems/Resume", { query: { userId, Limit: limit, MediaTypes: "Video", Fields: "SeriesName" } }),
      this.request<RawItems>("GET", "/Shows/NextUp", { query: { userId, limit, enableResumable: "false", enableRewatching: "false", fields: "SeriesName" } }),
    ]);
    const out: WatchItem[] = [];
    for (const i of resume?.Items ?? []) {
      const pct = i.UserData?.PlayedPercentage;
      out.push({
        kind: "resume",
        show: i.SeriesName ? clean(i.SeriesName, 120) : null,
        title: clean(i.Name, 160),
        episode: i.Type === "Episode" ? epCode(i) : null,
        progressPct: typeof pct === "number" ? Math.round(pct) : null,
      });
    }
    for (const i of next?.Items ?? []) {
      out.push({ kind: "next", show: clean(i.SeriesName, 120), title: clean(i.Name, 160), episode: epCode(i), progressPct: null });
    }
    return out.slice(0, limit * 2);
  }

  /** Movies/series whose title matches; exact (normalised) title matches first. */
  async findTitle(query: string): Promise<WatchTarget[]> {
    // IncludeItemTypes limits Type to these two.
    const r = await this.request<RawItems<RawItem & { Type: WatchTarget["type"] }>>("GET", "/Items", {
      query: { Recursive: "true", SearchTerm: query, IncludeItemTypes: "Movie,Series", Fields: "ProductionYear", Limit: 10 },
    });
    const all: WatchTarget[] = (r?.Items ?? []).map((i) => ({ id: String(i.Id), type: i.Type, title: clean(i.Name, 160), year: i.ProductionYear ?? null }));
    const exact = all.filter((t) => foldTitle(t.title) === foldTitle(query));
    return exact.length ? exact : all;
  }

  /** Episode ids of a series (only episodes that exist in the library), optionally limited to a season / up to an episode. */
  async episodes(seriesId: string, scope: { season?: number; episode?: number; through?: boolean }): Promise<{ id: string; code: string; played: boolean }[]> {
    const userId = await this.uid();
    const r = await this.request<RawItems>("GET", `/Shows/${encodeURIComponent(seriesId)}/Episodes`, { query: { userId, isMissing: "false", enableUserData: "true" } });
    return (r?.Items ?? [])
      .filter((e) => {
        const s = Number(e.ParentIndexNumber ?? 0);
        const n = Number(e.IndexNumber ?? 0);
        if (scope.season === undefined) return s > 0; // whole series: specials (season 0) excluded
        if (scope.through && scope.episode !== undefined) return s > 0 && (s < scope.season || (s === scope.season && n <= scope.episode));
        if (s !== scope.season) return false;
        return scope.episode === undefined || n === scope.episode;
      })
      .map((e) => ({ id: String(e.Id), code: epCode(e), played: !!e.UserData?.Played }));
  }

  async setPlayed(itemId: string, played: boolean): Promise<void> {
    const userId = await this.uid();
    await this.request(played ? "POST" : "DELETE", `/UserPlayedItems/${encodeURIComponent(itemId)}`, { query: { userId } });
  }

  /** Latest additions: movies, and episodes grouped by show. */
  async recentlyAdded(limit: number): Promise<RecentItem[]> {
    const r = await this.request<RawItems>("GET", "/Items", {
      query: { Recursive: "true", SortBy: "DateCreated", SortOrder: "Descending", IncludeItemTypes: "Movie,Episode", Fields: "DateCreated", Limit: Math.min(200, limit * 8) },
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
        const latest = epCode(i);
        const item: RecentItem = { type: "Series", title: show, detail: `1 new episode (${latest})`, added: i.DateCreated ?? "" };
        shows.set(show, { item, n: 1, latest });
        out.push(item);
      }
    }
    return out;
  }

  /**
   * Everything playable in one library, sorted by title (music: artist, then year). Played state is the
   * play-state user's. Series and albums count only items that exist on disk.
   */
  async library(kind: LibraryKind): Promise<LibraryRow[]> {
    const userId = await this.uid();
    const items = async (type: string, extra: Record<string, string> = {}) =>
      (await this.request<RawItems>("GET", "/Items", { query: { userId, Recursive: "true", IncludeItemTypes: type, EnableImages: "false", ...extra } }))?.Items ?? [];
    const yr = (i: RawItem) => (typeof i.ProductionYear === "number" ? i.ProductionYear : null);
    const byTitle = (a: { title: string }, b: { title: string }) => a.title.localeCompare(b.title);

    if (kind === "movies") {
      return (await items("Movie")).map((i) => ({ title: clean(i.Name, 160), year: yr(i), watched: !!i.UserData?.Played })).sort(byTitle);
    }
    if (kind === "tv") {
      const [series, eps] = await Promise.all([items("Series"), items("Episode", { IsMissing: "false" })]);
      const per = new Map<string | undefined, { seasons: Map<number, number>; unwatched: number }>();
      for (const e of eps) {
        const p = per.get(e.SeriesId) ?? { seasons: new Map<number, number>(), unwatched: 0 };
        per.set(e.SeriesId, p);
        const s = Number(e.ParentIndexNumber ?? 0);
        p.seasons.set(s, (p.seasons.get(s) ?? 0) + 1);
        if (!e.UserData?.Played) p.unwatched += 1;
      }
      return series
        .map((s) => {
          const p = per.get(s.Id);
          const seasons = [...(p?.seasons ?? [])].sort((a, b) => a[0] - b[0]);
          return {
            title: clean(s.Name, 160),
            year: yr(s),
            episodes: seasons.reduce((n, [, c]) => n + c, 0),
            seasons: seasons.map(([n, c]) => `${n === 0 ? "Specials" : `S${n}`} ${c}`).join(", "),
            unwatched: p?.unwatched ?? 0,
          };
        })
        .sort(byTitle);
    }
    const [albums, tracks] = await Promise.all([items("MusicAlbum", { Fields: "AlbumArtist" }), items("Audio")]);
    const count = new Map<string | undefined, number>();
    for (const t of tracks) if (t.AlbumId) count.set(t.AlbumId, (count.get(t.AlbumId) ?? 0) + 1);
    return albums
      .map((a) => ({ artist: clean(a.AlbumArtist ?? a.AlbumArtists?.[0]?.Name ?? "", 120), album: clean(a.Name, 160), year: yr(a), tracks: count.get(a.Id) ?? 0 }))
      .sort((a, b) => a.artist.localeCompare(b.artist) || (a.year ?? 0) - (b.year ?? 0) || a.album.localeCompare(b.album));
  }

  async nowPlaying(): Promise<Session[]> {
    return (await this.list<RawSession>("/Sessions")).flatMap((x) => {
      const item = x.NowPlayingItem;
      if (!item) return [];
      return [
        {
          user: clean(x.UserName, 60),
          device: clean(x.DeviceName, 60),
          client: clean(x.Client, 40),
          playing: clean(item.SeriesName ? `${item.SeriesName} - ${item.Name}` : item.Name, 160),
          paused: !!x.PlayState?.IsPaused,
        },
      ];
    });
  }

  /**
   * Is this title in the Jellyfin library? Jellyfin's provider-id filter is unreliable (and anime libraries often
   * carry only AniList/AniDB ids), so search by title and match on the TMDB id when present, otherwise on a
   * normalised title plus production year (+/- 1).
   */
  async findInLibrary(
    type: "movie" | "tv",
    q: { tmdbId: number; titles: string[]; year: number | null },
  ): Promise<LibraryMatch> {
    const wanted = new Set(q.titles.filter(Boolean).map((t) => foldTitle(t)));
    const items = await this.titleSearch(type === "movie" ? "Movie" : "Series", q.titles);
    const byTmdb = items.find((i) => String(i.ProviderIds?.Tmdb ?? "") === String(q.tmdbId));
    const sameYear = (i: RawItem) => q.year === null || !i.ProductionYear || Math.abs(i.ProductionYear - q.year) <= 1;
    const item = byTmdb ?? items.find((i) => wanted.has(foldTitle(String(i.Name ?? ""))) && !i.ProviderIds?.Tmdb && sameYear(i));
    if (!item) return { inLibrary: false };
    const matchedBy = byTmdb ? "tmdb" : "title";
    if (type === "movie") return { inLibrary: true, matchedBy };
    return { inLibrary: true, ...(await this.episodeCounts(item.Id)), matchedBy };
  }

  /**
   * Only episodes that have a file (IsMissing=false), grouped by season, so a stray season is never mistaken for
   * the one the user asked about.
   */
  private async episodeCounts(seriesId: string | undefined): Promise<Required<Pick<LibraryMatch, "episodes" | "seasons">>> {
    const eps = await this.request<RawItems>("GET", "/Items", {
      query: { Recursive: "true", ParentId: seriesId, IncludeItemTypes: "Episode", IsMissing: "false", Fields: "ParentIndexNumber", Limit: 5000 },
    });
    const bySeason = new Map<number, number>();
    for (const e of eps?.Items ?? []) {
      const n = Number(e.ParentIndexNumber);
      if (Number.isInteger(n)) bySeason.set(n, (bySeason.get(n) ?? 0) + 1);
    }
    const seasons = [...bySeason].sort((a, b) => a[0] - b[0]).map(([season, episodes]) => ({ season, episodes }));
    return { episodes: Number(eps?.TotalRecordCount ?? eps?.Items?.length ?? 0), seasons };
  }

  /** Items found by searching for the first two distinct titles, each item once. */
  private async titleSearch(itemType: "Movie" | "Series", titles: string[]): Promise<RawItem[]> {
    const seen = new Map<string | undefined, RawItem>();
    for (const term of [...new Set(titles.filter(Boolean))].slice(0, 2)) {
      const r = await this.request<RawItems>("GET", "/Items", { query: { Recursive: "true", SearchTerm: term, IncludeItemTypes: itemType, Fields: "ProviderIds,ProductionYear", Limit: 20 } });
      for (const i of r?.Items ?? []) seen.set(i.Id, i);
    }
    return [...seen.values()];
  }
}
