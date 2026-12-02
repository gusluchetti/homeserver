import { clean, year } from "../sanitize.js";
import { normalizeQueue, type QueueItem } from "./arr.js";
import { JsonClient, type ClientOptions } from "./http.js";

export interface AlbumCandidate {
  albumId: string; // MusicBrainz release-group id (Lidarr's foreignAlbumId)
  title: string;
  artist: string;
  year: number | null;
  type: string;
  secondaryTypes: string[];
  /** "in library (12/12 tracks)", "wanted (monitored, 0/12 tracks)", "not added" */
  library: string;
  inLibrary: boolean;
}

export interface AddAlbumResult {
  title: string;
  artist: string;
  action: "added" | "monitored" | "already_downloaded";
}

const QUALITY_PROFILE = "Lossless + 320";
const METADATA_PROFILE = "Albums + EPs";
const ROOT = "/data/media/music";

const norm = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** MusicBrainz search ranking is noisy (covers, remixes): prefer the artist/title named in the query and plain albums. */
function score(q: string, a: any): number {
  const nq = ` ${norm(q)} `;
  let s = 0;
  if (a.artist?.artistName && nq.includes(` ${norm(a.artist.artistName)} `)) s += 3;
  if (a.title && nq.includes(` ${norm(a.title)} `)) s += 2;
  if (!(a.secondaryTypes ?? []).length) s += 1;
  if (a.albumType === "Album") s += 0.5;
  return s;
}

function libraryLabel(a: any): { label: string; inLibrary: boolean } {
  if (!a?.id) return { label: "not added", inLibrary: false };
  const have = Number(a.statistics?.trackFileCount ?? 0);
  const total = Number(a.statistics?.totalTrackCount ?? a.statistics?.trackCount ?? 0);
  if (have > 0 && total > 0 && have >= total) return { label: `in library (${have}/${total} tracks)`, inLibrary: true };
  if (have > 0) return { label: `partly in library (${have}/${total} tracks)`, inLibrary: true };
  return { label: a.monitored ? `wanted (monitored, 0/${total || "?"} tracks)` : "known to Lidarr, not monitored", inLibrary: false };
}

export class LidarrClient extends JsonClient {
  constructor(opts: ClientOptions) {
    super("Lidarr", opts, (key) => ({ "X-Api-Key": key }));
  }

  private async libraryAlbum(foreignAlbumId: string): Promise<any | null> {
    const r = await this.request<any[]>("GET", "/api/v1/album", { foreignAlbumId, includeAllArtistAlbums: "false" });
    return r?.find((a) => a.foreignAlbumId === foreignAlbumId) ?? null;
  }

  async searchAlbums(query: string, limit = 8): Promise<AlbumCandidate[]> {
    const found = (await this.request<any[]>("GET", "/api/v1/album/lookup", { term: query })) ?? [];
    const ranked = found
      .map((a, i) => ({ a, i, s: score(query, a) }))
      .sort((x, y) => y.s - x.s || x.i - y.i)
      .slice(0, limit)
      .map((x) => x.a);
    return Promise.all(
      ranked.map(async (a) => {
        const lib = libraryLabel((await this.libraryAlbum(String(a.foreignAlbumId)).catch(() => null)) ?? a);
        return {
          albumId: String(a.foreignAlbumId),
          title: clean(a.title, 160),
          artist: clean(a.artist?.artistName, 120),
          year: year(a.releaseDate),
          type: clean(a.albumType, 20),
          secondaryTypes: (a.secondaryTypes ?? []).map((t: unknown) => clean(t, 20)),
          library: lib.label,
          inLibrary: lib.inLibrary,
        };
      }),
    );
  }

  private async profileIds(): Promise<{ quality: number; metadata: number }> {
    const [q, m] = await Promise.all([
      this.request<{ id: number; name: string }[]>("GET", "/api/v1/qualityprofile"),
      this.request<{ id: number; name: string }[]>("GET", "/api/v1/metadataprofile"),
    ]);
    const pick = (xs: { id: number; name: string }[] | null, name: string) => xs?.find((x) => x.name === name)?.id ?? xs?.find((x) => x.name !== "None")?.id ?? 1;
    return { quality: pick(q, QUALITY_PROFILE), metadata: pick(m, METADATA_PROFILE) };
  }

  /**
   * Add one album (and its artist, unmonitored for everything else) and search for it. If the album is already
   * in Lidarr it is monitored and searched instead. Never touches other albums of the artist.
   */
  async requestAlbum(foreignAlbumId: string): Promise<AddAlbumResult | null> {
    const existing = await this.libraryAlbum(foreignAlbumId);
    if (existing) {
      const title = clean(existing.title, 160);
      const artist = clean(existing.artist?.artistName, 120);
      if (libraryLabel(existing).label.startsWith("in library")) return { title, artist, action: "already_downloaded" };
      await this.request("PUT", "/api/v1/album/monitor", undefined, { albumIds: [existing.id], monitored: true });
      await this.request("POST", "/api/v1/command", undefined, { name: "AlbumSearch", albumIds: [existing.id] });
      return { title, artist, action: "monitored" };
    }
    const found = (await this.request<any[]>("GET", "/api/v1/album/lookup", { term: `lidarr:${foreignAlbumId}` })) ?? [];
    const album = found.find((a) => String(a.foreignAlbumId) === foreignAlbumId);
    if (!album) return null;
    const p = await this.profileIds();
    const artists = (await this.request<any[]>("GET", "/api/v1/artist", { mbId: album.artist?.foreignArtistId })) ?? [];
    const knownArtist = artists.find((x) => x.foreignArtistId === album.artist?.foreignArtistId);
    const artist = knownArtist
      ? { ...knownArtist }
      : {
          ...album.artist,
          qualityProfileId: p.quality,
          metadataProfileId: p.metadata,
          rootFolderPath: ROOT,
          monitored: true,
          monitorNewItems: "none",
          addOptions: { monitor: "none", searchForMissingAlbums: false },
        };
    await this.request("POST", "/api/v1/album", undefined, {
      ...album,
      monitored: true,
      anyReleaseOk: true,
      artist,
      addOptions: { searchForNewAlbum: true },
    });
    return { title: clean(album.title, 160), artist: clean(album.artist?.artistName, 120), action: "added" };
  }

  async queue(): Promise<QueueItem[]> {
    const r = await this.request<{ records?: any[] }>("GET", "/api/v1/queue", { pageSize: 100, includeArtist: "true", includeAlbum: "true" });
    return normalizeQueue("lidarr", r?.records ?? []);
  }
}
