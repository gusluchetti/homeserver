import { clean, year } from "../sanitize.js";
import { normalizeQueue, type QueueItem } from "./arr.js";
import { JsonClient, type ClientOptions } from "./http.js";
import type { IndexerRelease, ProwlarrClient } from "./prowlarr.js";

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
  /** Artist renamed on MusicBrainz ("formerly X"): release found under the old name and sent to Lidarr. */
  formerName?: string;
  pushedRelease?: string | null;
}

/** "formerly Kanye West" -> "Kanye West" */
export const formerName = (disambiguation: unknown): string | null => {
  const m = /\bformerly(?: known as)? ([^,;()]+)/i.exec(String(disambiguation ?? ""));
  return m ? m[1]!.trim() : null;
};

/** Best release for the profile: FLAC first, then 320/V0, then most seeders; nothing below that. */
export function pickRelease(list: IndexerRelease[], albumTitle: string): IndexerRelease | null {
  const t = norm(albumTitle);
  const rank = (r: IndexerRelease) => (/\b(flac|lossless|alac)\b/i.test(r.title) ? 2 : /\b(320|v0)\b/i.test(r.title) ? 1 : 0);
  return (
    list
      .filter((r) => r.seeders > 0 && rank(r) > 0 && norm(r.title).includes(t) && (r.magnetUrl || r.downloadUrl))
      .sort((a, b) => rank(b) - rank(a) || b.seeders - a.seeders)[0] ?? null
  );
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
  constructor(
    opts: ClientOptions,
    private readonly prowlarr?: ProwlarrClient,
  ) {
    super("Lidarr", opts, (key) => ({ "X-Api-Key": key }));
  }

  private async libraryAlbum(foreignAlbumId: string): Promise<any | null> {
    const r = await this.request<any[]>("GET", "/api/v1/album", { foreignAlbumId, includeAllArtistAlbums: "false" });
    return r?.find((a) => a.foreignAlbumId === foreignAlbumId) ?? null;
  }

  private lookupAlbums(term: string): Promise<any[]> {
    return this.request<any[]>("GET", "/api/v1/album/lookup", { term }).then((r) => r ?? []);
  }

  /**
   * Album search. MusicBrainz matches the whole term against titles only, so "Kanye West Graduation" finds
   * nothing useful (the artist is listed as "Ye"). When no result matches both artist and title, the query is
   * also split into "<artist words> <title words>": the artist part goes through artist lookup (which knows
   * aliases like "formerly Kanye West") and albums of those artists whose title matches get a boost.
   */
  async searchAlbums(query: string, limit = 8): Promise<AlbumCandidate[]> {
    const pool = new Map<string, { a: any; i: number; boost: number }>();
    const add = (list: any[], boost: (a: any) => number) =>
      list.forEach((a, i) => {
        const id = String(a.foreignAlbumId);
        const cur = pool.get(id);
        const b = boost(a);
        if (!cur) pool.set(id, { a, i: pool.size + i, boost: b });
        else cur.boost = Math.max(cur.boost, b);
      });
    add(await this.lookupAlbums(query), () => 0);

    const words = query.trim().split(/\s+/).slice(0, 6);
    const strong = [...pool.values()].some((x) => score(query, x.a) >= 5);
    if (!strong && words.length >= 2) {
      const splits = await Promise.all(
        words.slice(1).map(async (_, k) => {
          const artistPart = words.slice(0, k + 1).join(" ");
          const titlePart = words.slice(k + 1).join(" ");
          const [artists, albums] = await Promise.all([
            this.request<any[]>("GET", "/api/v1/artist/lookup", { term: artistPart }).catch(() => []),
            this.lookupAlbums(titlePart).catch(() => []),
          ]);
          const ids = new Set((artists ?? []).slice(0, 5).map((x) => x.foreignArtistId));
          return { albums, titlePart, ids };
        }),
      );
      for (const sp of splits) {
        add(sp.albums, (a) => (!sp.ids.has(a.artist?.foreignArtistId) ? 0 : norm(String(a.title)) === norm(sp.titlePart) ? 4 : 3));
      }
    }
    const ranked = [...pool.values()]
      .map((x) => ({ ...x, s: score(query, x.a) + x.boost }))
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
      await this.monitorAndSearch(existing);
      return { title, artist, action: "monitored", ...(await this.searchFormerName(existing)) };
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
      addOptions: { searchForNewAlbum: false },
    });
    // A new artist added with monitor "none" ends up unmonitored together with every album, this one included:
    // re-monitor explicitly, then search.
    const added = await this.libraryAlbum(foreignAlbumId);
    if (added) await this.monitorAndSearch(added);
    const former = added ? await this.searchFormerName(added) : {};
    return { title: clean(album.title, 160), artist: clean(album.artist?.artistName, 120), action: "added", ...former };
  }

  /**
   * Lidarr searches indexers with the current MusicBrainz artist name. For renamed artists ("Ye", formerly
   * "Kanye West") releases still carry the old name, so Lidarr finds nothing: search Prowlarr with the former
   * name and push the best release to Lidarr for this album (Lidarr still checks it against the profile).
   */
  private async searchFormerName(album: any): Promise<Pick<AddAlbumResult, "formerName" | "pushedRelease">> {
    if (!this.prowlarr) return {};
    const artistId = Number(album.artistId ?? album.artist?.id);
    const artist = artistId ? await this.request<any>("GET", `/api/v1/artist/${artistId}`).catch(() => null) : null;
    const former = formerName(artist?.disambiguation);
    if (!former) return {};
    const found = await this.prowlarr.searchMusic(`${former} ${album.title}`).catch(() => []);
    const best = pickRelease(found, String(album.title));
    if (!best) return { formerName: clean(former, 80), pushedRelease: null };
    // Lidarr answers "approved" even when sending to the download client fails: check its history for the grab.
    const grabbed = async () => ((await this.request<any[]>("GET", "/api/v1/history/artist", { artistId }).catch(() => [])) ?? []).filter((e) => e.eventType === "grabbed");
    const before = new Set((await grabbed()).map((e) => e.id));
    const pushed = await this.request<any>("POST", "/api/v1/release/push", undefined, {
      title: best.title,
      magnetUrl: best.magnetUrl,
      downloadUrl: best.downloadUrl ?? best.magnetUrl,
      protocol: "torrent",
      publishDate: best.publishDate,
      size: best.size,
      seeders: best.seeders,
      indexer: best.indexer,
      albumId: album.id,
    });
    const ok = (Array.isArray(pushed) ? pushed : [pushed]).some((x) => x?.approved) && (await grabbed()).some((e) => !before.has(e.id) && e.sourceTitle === best.title);
    return { formerName: clean(former, 80), pushedRelease: ok ? clean(best.title, 160) : null };
  }

  /** Album wanted = artist monitored (new releases stay off) + album monitored; then search for it. */
  private async monitorAndSearch(album: any): Promise<void> {
    const artistId = Number(album.artistId ?? album.artist?.id);
    if (artistId) {
      const a = await this.request<any>("GET", `/api/v1/artist/${artistId}`);
      if (a && (!a.monitored || a.monitorNewItems !== "none")) {
        await this.request("PUT", `/api/v1/artist/${artistId}`, undefined, { ...a, monitored: true, monitorNewItems: "none" });
      }
    }
    await this.request("PUT", "/api/v1/album/monitor", undefined, { albumIds: [album.id], monitored: true });
    await this.request("POST", "/api/v1/command", undefined, { name: "AlbumSearch", albumIds: [album.id] });
  }

  async queue(): Promise<QueueItem[]> {
    const r = await this.request<{ records?: any[] }>("GET", "/api/v1/queue", { pageSize: 100, includeArtist: "true", includeAlbum: "true" });
    return normalizeQueue("lidarr", r?.records ?? []);
  }
}
