/** Jellyfin playback sessions and library additions; titles added to Sonarr/Radarr. All titles are untrusted text: cleaned. */
import { clean, getJson, type FetchLike } from "./http.js";

export type PlayMethod = "direct" | "transcode-hw" | "transcode-sw";

export interface Play {
  user: string;
  device: string;
  client: string;
  kind: string;
  title: string;
  series: string | null;
  itemId: string;
  method: PlayMethod;
  paused: boolean;
}

export interface LibraryAdd {
  itemId: string;
  ts: number;
  kind: string;
  title: string;
  series: string | null;
}

export interface MediaRequest {
  id: number;
  ts: number;
  kind: string;
  title: string;
  status: string;
}

// Jellyfin and Sonarr/Radarr responses: only the fields read here.
type RawItem = {
  Id?: string;
  Type?: string;
  Name?: string;
  SeriesName?: string;
  AlbumArtist?: string;
  AlbumArtists?: { Name?: string }[];
  ParentIndexNumber?: number;
  IndexNumber?: number;
  DateCreated?: string;
};
type RawSession = {
  UserName?: string;
  DeviceName?: string;
  Client?: string;
  NowPlayingItem?: RawItem;
  PlayState?: { PlayMethod?: string; IsPaused?: boolean };
  TranscodingInfo?: { HardwareAccelerationType?: string };
};
type RawArrTitle = { id?: number; title?: string; added?: string; hasFile?: boolean; statistics?: { percentOfEpisodes?: number } };

type Service = { url: string; apiKey: string };

const episodeCode = (i: RawItem): string => `S${String(i.ParentIndexNumber ?? 0).padStart(2, "0")}E${String(i.IndexNumber ?? 0).padStart(2, "0")}`;

function playMethod(s: RawSession): PlayMethod {
  if (s.PlayState?.PlayMethod !== "Transcode") return "direct";
  const hw = s.TranscodingInfo?.HardwareAccelerationType;
  return hw && hw !== "none" ? "transcode-hw" : "transcode-sw";
}

function toPlay(s: RawSession, i: RawItem): Play {
  const series = i.SeriesName ?? (i.Type === "Audio" ? i.AlbumArtist : undefined);
  return {
    user: clean(s.UserName, 60),
    device: clean(s.DeviceName, 60),
    client: clean(s.Client, 40),
    kind: clean(i.Type, 20),
    title: clean(i.Type === "Episode" && i.SeriesName ? `${i.SeriesName} ${episodeCode(i)}` : i.Name, 160),
    series: series ? clean(series, 120) : null,
    itemId: i.Id ?? "",
    method: playMethod(s),
    paused: !!s.PlayState?.IsPaused,
  };
}

export function parseSessions(sessions: (RawSession | null)[] | null): Play[] {
  return (sessions ?? []).flatMap((s) => (s?.NowPlayingItem ? [toPlay(s, s.NowPlayingItem)] : []));
}

function addSeries(i: RawItem): string | null {
  if (i.Type === "Episode") return clean(i.SeriesName, 120);
  if (i.Type === "MusicAlbum") return clean(i.AlbumArtist ?? i.AlbumArtists?.[0]?.Name, 120) || null;
  return null;
}

function toLibraryAdd(i: RawItem | null): LibraryAdd[] {
  if (!i?.Id || !i.DateCreated) return [];
  const ts = Math.floor(Date.parse(i.DateCreated) / 1000);
  if (!Number.isFinite(ts)) return [];
  const title = i.Type === "Episode" ? `${episodeCode(i)} ${i.Name ?? ""}` : i.Name;
  return [{ itemId: i.Id, ts, kind: clean(i.Type, 20), title: clean(title, 160), series: addSeries(i) }];
}

const SERIES_ID_OFFSET = 1_000_000_000;

export class MediaCollector {
  constructor(
    private readonly jf: Service,
    private readonly sonarr: Service,
    private readonly radarr: Service,
    private readonly fetchImpl?: FetchLike,
  ) {}

  private jget<T>(path: string, q: Record<string, string>): Promise<T | null> {
    const u = new URL(this.jf.url.replace(/\/+$/, "") + path);
    for (const [k, v] of Object.entries(q)) u.searchParams.set(k, v);
    return getJson<T>("Jellyfin", u, { fetch: this.fetchImpl, headers: { Authorization: `MediaBrowser Token="${this.jf.apiKey}"` } });
  }

  private async titles(svc: Service, name: string, path: string): Promise<RawArrTitle[]> {
    return (await getJson<RawArrTitle[]>(name, svc.url.replace(/\/+$/, "") + path, { fetch: this.fetchImpl, headers: { "X-Api-Key": svc.apiKey } })) ?? [];
  }

  async plays(): Promise<Play[]> {
    return parseSessions(await this.jget<RawSession[]>("/Sessions", { ActiveWithinSeconds: "180" }));
  }

  /** Newest library items (movies, episodes, albums), newest first. */
  async recentAdds(limit = 300): Promise<LibraryAdd[]> {
    const r = await this.jget<{ Items?: (RawItem | null)[] }>("/Items", {
      Recursive: "true",
      SortBy: "DateCreated",
      SortOrder: "Descending",
      IncludeItemTypes: "Movie,Episode,MusicAlbum",
      Fields: "DateCreated",
      Limit: String(limit),
    });
    return (r?.Items ?? []).flatMap(toLibraryAdd);
  }

  /**
   * Requests = titles added to Sonarr/Radarr in the last 30 days (the MCP and the web UIs both add there).
   * Ids: movies keep Radarr's id, series are offset so the two never collide.
   */
  async requests(now = Date.now()): Promise<MediaRequest[]> {
    const since = now / 1000 - 30 * 86400;
    const [series, movies] = await Promise.all([this.titles(this.sonarr, "Sonarr", "/api/v3/series"), this.titles(this.radarr, "Radarr", "/api/v3/movie")]);
    const request = (x: RawArrTitle, kind: "tv" | "movie", done: boolean): MediaRequest[] => {
      const ts = Math.floor(Date.parse(x.added ?? "") / 1000);
      if (!(ts >= since)) return [];
      const id = (kind === "tv" ? SERIES_ID_OFFSET : 0) + (x.id ?? NaN);
      return [{ id, ts, kind, title: clean(x.title, 160), status: done ? "completed" : "requested" }];
    };
    return [
      ...series.flatMap((x) => request(x, "tv", (x.statistics?.percentOfEpisodes ?? 0) >= 100)),
      ...movies.flatMap((x) => request(x, "movie", !!x.hasFile)),
    ];
  }
}
