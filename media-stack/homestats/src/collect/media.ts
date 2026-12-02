/** Jellyfin playback sessions and library additions; Seerr requests. All titles are untrusted text: cleaned. */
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

export interface SeerrRequest {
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

const SEERR_STATUS: Record<number, string> = { 1: "pending", 2: "approved", 3: "declined", 4: "failed", 5: "completed" };

export class MediaCollector {
  constructor(
    private readonly jf: { url: string; apiKey: string },
    private readonly seerr: { url: string; apiKey: string },
    private readonly fetchImpl?: FetchLike,
  ) {}

  private jget<T>(path: string, q: Record<string, string> = {}): Promise<T> {
    const u = new URL(this.jf.url.replace(/\/+$/, "") + path);
    for (const [k, v] of Object.entries(q)) u.searchParams.set(k, v);
    return getJson<T>("Jellyfin", u, { fetch: this.fetchImpl, headers: { Authorization: `MediaBrowser Token="${this.jf.apiKey}"` } });
  }

  private sget<T>(path: string): Promise<T> {
    return getJson<T>("Seerr", this.seerr.url.replace(/\/+$/, "") + path, { fetch: this.fetchImpl, headers: { "X-Api-Key": this.seerr.apiKey } });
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

  /** Recent Seerr requests with titles (one detail lookup per request not seen before). */
  async requests(known: Set<number>, take = 50): Promise<SeerrRequest[]> {
    const r = await this.sget<{ results?: any[] }>(`/api/v1/request?take=${take}&skip=0&sort=added`);
    const out: SeerrRequest[] = [];
    for (const q of r?.results ?? []) {
      const kind = q?.type === "tv" ? "tv" : "movie";
      const base = {
        id: Number(q.id),
        ts: Math.floor(Date.parse(q.createdAt) / 1000),
        kind,
        status: SEERR_STATUS[Number(q.status)] ?? String(q.status),
        requestedBy: clean(q.requestedBy?.displayName ?? q.requestedBy?.username, 60),
      };
      if (!Number.isFinite(base.id) || !Number.isFinite(base.ts)) continue;
      let title = "";
      if (!known.has(base.id) && q.media?.tmdbId) {
        try {
          const d = await this.sget<any>(`/api/v1/${kind}/${q.media.tmdbId}`);
          title = clean(d?.title ?? d?.name, 160);
        } catch {
          // keep empty: filled on a later pass
        }
      }
      out.push({ ...base, title });
    }
    return out;
  }
}
