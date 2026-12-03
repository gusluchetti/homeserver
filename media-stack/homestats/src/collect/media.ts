/** Jellyfin playback sessions and library additions; titles added to Sonarr/Radarr. All titles are untrusted text: cleaned. */
import { clean, getJson, type FetchLike } from "./http.js";

export interface Play {
  user: string;
  device: string;
  client: string;
  kind: string;
  title: string;
  series: string | null;
  itemId: string;
  /** direct | transcode-hw | transcode-sw */
  method: string;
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
  requestedBy: string;
}

export function parseSessions(sessions: any[]): Play[] {
  return (sessions ?? [])
    .filter((s) => s?.NowPlayingItem)
    .map((s) => {
      const i = s.NowPlayingItem;
      const transcoding = s.PlayState?.PlayMethod === "Transcode";
      const hw = s.TranscodingInfo?.HardwareAccelerationType;
      const series = i.SeriesName ?? (i.Type === "Audio" ? (i.AlbumArtist ?? null) : null);
      return {
        user: clean(s.UserName, 60),
        device: clean(s.DeviceName, 60),
        client: clean(s.Client, 40),
        kind: clean(i.Type, 20),
        title: clean(i.Type === "Episode" && i.SeriesName ? `${i.SeriesName} S${String(i.ParentIndexNumber ?? 0).padStart(2, "0")}E${String(i.IndexNumber ?? 0).padStart(2, "0")}` : i.Name, 160),
        series: series ? clean(series, 120) : null,
        itemId: String(i.Id ?? ""),
        method: !transcoding ? "direct" : hw && hw !== "none" ? "transcode-hw" : "transcode-sw",
        paused: !!s.PlayState?.IsPaused,
      };
    });
}

const SERIES_ID_OFFSET = 1_000_000_000;

export class MediaCollector {
  constructor(
    private readonly jf: { url: string; apiKey: string },
    private readonly sonarr: { url: string; apiKey: string },
    private readonly radarr: { url: string; apiKey: string },
    private readonly fetchImpl?: FetchLike,
  ) {}

  private jget<T>(path: string, q: Record<string, string> = {}): Promise<T> {
    const u = new URL(this.jf.url.replace(/\/+$/, "") + path);
    for (const [k, v] of Object.entries(q)) u.searchParams.set(k, v);
    return getJson<T>("Jellyfin", u, { fetch: this.fetchImpl, headers: { Authorization: `MediaBrowser Token="${this.jf.apiKey}"` } });
  }

  private aget<T>(svc: { url: string; apiKey: string }, name: string, path: string): Promise<T> {
    return getJson<T>(name, svc.url.replace(/\/+$/, "") + path, { fetch: this.fetchImpl, headers: { "X-Api-Key": svc.apiKey } });
  }


  async plays(): Promise<Play[]> {
    return parseSessions(await this.jget<any[]>("/Sessions", { ActiveWithinSeconds: "180" }));
  }

  /** Newest library items (movies, episodes, albums), newest first. */
  async recentAdds(limit = 300): Promise<LibraryAdd[]> {
    const r = await this.jget<{ Items?: any[] }>("/Items", {
      Recursive: "true",
      SortBy: "DateCreated",
      SortOrder: "Descending",
      IncludeItemTypes: "Movie,Episode,MusicAlbum",
      Fields: "DateCreated",
      Limit: String(limit),
    });
    return (r?.Items ?? [])
      .filter((i) => i?.Id && i?.DateCreated)
      .map((i) => ({
        itemId: String(i.Id),
        ts: Math.floor(Date.parse(i.DateCreated) / 1000),
        kind: clean(i.Type, 20),
        title: clean(
          i.Type === "Episode" ? `S${String(i.ParentIndexNumber ?? 0).padStart(2, "0")}E${String(i.IndexNumber ?? 0).padStart(2, "0")} ${i.Name ?? ""}` : i.Name,
          160,
        ),
        series: i.Type === "Episode" ? clean(i.SeriesName, 120) : i.Type === "MusicAlbum" ? clean(i.AlbumArtist ?? i.AlbumArtists?.[0]?.Name, 120) || null : null,
      }))
      .filter((a) => Number.isFinite(a.ts));
  }

  /**
   * Requests = titles added to Sonarr/Radarr in the last 30 days (the MCP and the web UIs both add there).
   * Ids: movies keep Radarr's id, series are offset so the two never collide.
   */
  async requests(now = Date.now()): Promise<MediaRequest[]> {
    const since = now / 1000 - 30 * 86400;
    const [series, movies] = await Promise.all([this.aget<any[]>(this.sonarr, "Sonarr", "/api/v3/series"), this.aget<any[]>(this.radarr, "Radarr", "/api/v3/movie")]);
    const out: MediaRequest[] = [];
    for (const x of series ?? []) {
      const ts = Math.floor(Date.parse(x.added) / 1000);
      if (!(ts >= since)) continue;
      const done = Number(x.statistics?.percentOfEpisodes ?? 0) >= 100;
      out.push({ id: SERIES_ID_OFFSET + Number(x.id), ts, kind: "tv", title: clean(x.title, 160), status: done ? "completed" : "requested", requestedBy: "" });
    }
    for (const x of movies ?? []) {
      const ts = Math.floor(Date.parse(x.added) / 1000);
      if (!(ts >= since)) continue;
      out.push({ id: Number(x.id), ts, kind: "movie", title: clean(x.title, 160), status: x.hasFile ? "completed" : "requested", requestedBy: "" });
    }
    return out;
  }

}
