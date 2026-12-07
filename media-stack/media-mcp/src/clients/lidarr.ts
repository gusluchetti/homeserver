import { clean, foldTitle, year, type Coerced } from "../sanitize.js";
import { JsonClient, type ClientOptions } from "./http.js";
import { normalizeQueue, type QueueItem, type RawHistory, type RawPushResult, type RawQueueRecord } from "./releases.js";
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
export const formerName = (disambiguation: string | null | undefined): string | null => /\bformerly(?: known as)? ([^,;()]+)/i.exec(disambiguation ?? "")?.[1]?.trim() ?? null;

interface RawArtist {
  id?: number;
  artistName?: string;
  foreignArtistId?: string;
  monitored?: boolean;
  monitorNewItems?: string;
  disambiguation?: string | null;
}

interface RawAlbum {
  id?: number;
  foreignAlbumId?: string;
  title?: string;
  albumType?: string;
  secondaryTypes?: string[] | null;
  releaseDate?: string | null;
  monitored?: boolean;
  artistId?: number;
  artist?: RawArtist;
  statistics?: { trackFileCount?: Coerced; totalTrackCount?: Coerced; trackCount?: Coerced };
}

interface IdName {
  id: number;
  name: string;
}

function formatRank(r: IndexerRelease): number {
  if (/\b(flac|lossless|alac)\b/i.test(r.title)) return 2;
  return /\b(320|v0)\b/i.test(r.title) ? 1 : 0;
}

/** Best release for the profile: FLAC first, then 320/V0, then most seeders; nothing below that. */
export function pickRelease(list: IndexerRelease[], albumTitle: string): IndexerRelease | null {
  const t = norm(albumTitle);
  return (
    list
      .filter((r) => r.seeders > 0 && formatRank(r) > 0 && norm(r.title).includes(t) && (r.magnetUrl || r.downloadUrl))
      .sort((a, b) => formatRank(b) - formatRank(a) || b.seeders - a.seeders)[0] ?? null
  );
}

const QUALITY_PROFILE = "Lossless + 320";
const METADATA_PROFILE = "Albums + EPs";
const ROOT = "/data/media/music";

const norm = (s: string) => foldTitle(s, " ");

/** MusicBrainz search ranking is noisy (covers, remixes): prefer the artist/title named in the query and plain albums. */
function score(q: string, a: RawAlbum): number {
  const nq = ` ${norm(q)} `;
  let s = 0;
  if (a.artist?.artistName && nq.includes(` ${norm(a.artist.artistName)} `)) s += 3;
  if (a.title && nq.includes(` ${norm(a.title)} `)) s += 2;
  if (!(a.secondaryTypes ?? []).length) s += 1;
  if (a.albumType === "Album") s += 0.5;
  return s;
}

function libraryLabel(a: RawAlbum): { label: string; inLibrary: boolean } {
  if (!a.id) return { label: "not added", inLibrary: false };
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

  private async libraryAlbum(foreignAlbumId: string): Promise<RawAlbum | null> {
    const r = await this.list<RawAlbum>("/api/v1/album", { query: { foreignAlbumId, includeAllArtistAlbums: "false" } });
    return r.find((a) => a.foreignAlbumId === foreignAlbumId) ?? null;
  }

  private lookupAlbums(term: string): Promise<RawAlbum[]> {
    return this.list<RawAlbum>("/api/v1/album/lookup", { query: { term } });
  }

  /**
   * Album search. MusicBrainz matches the whole term against titles only, so "Kanye West Graduation" finds
   * nothing useful (the artist is listed as "Ye"). When no result matches both artist and title, the query is
   * also split into "<artist words> <title words>": the artist part goes through artist lookup (which knows
   * aliases like "formerly Kanye West") and albums of those artists whose title matches get a boost.
   */
  async searchAlbums(query: string, limit = 8): Promise<AlbumCandidate[]> {
    const pool = new Map<string, { a: RawAlbum; i: number; boost: number }>();
    const add = (list: RawAlbum[], boost: (a: RawAlbum) => number) =>
      list.forEach((a) => {
        if (!a.foreignAlbumId) return;
        const id = a.foreignAlbumId;
        const cur = pool.get(id);
        const b = boost(a);
        if (!cur) pool.set(id, { a, i: pool.size, boost: b });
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
            this.list<RawArtist>("/api/v1/artist/lookup", { query: { term: artistPart } }).catch(() => []),
            this.lookupAlbums(titlePart).catch(() => []),
          ]);
          const ids = new Set(artists.slice(0, 5).flatMap((x) => (x.foreignArtistId ? [x.foreignArtistId] : [])));
          return { albums, titlePart, ids };
        }),
      );
      for (const sp of splits) {
        add(sp.albums, (a) => {
          const artistId = a.artist?.foreignArtistId;
          if (!artistId || !sp.ids.has(artistId)) return 0;
          return norm(a.title ?? "") === norm(sp.titlePart) ? 4 : 3;
        });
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
          secondaryTypes: (a.secondaryTypes ?? []).map((t) => clean(t, 20)),
          library: lib.label,
          inLibrary: lib.inLibrary,
        };
      }),
    );
  }

  private async profileIds(): Promise<{ quality: number; metadata: number }> {
    const [q, m] = await Promise.all([
      this.request<IdName[] | null>("GET", "/api/v1/qualityprofile"),
      this.request<IdName[] | null>("GET", "/api/v1/metadataprofile"),
    ]);
    const pick = (xs: IdName[] | null, name: string) => xs?.find((x) => x.name === name)?.id ?? xs?.find((x) => x.name !== "None")?.id ?? 1;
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
    const album = (await this.lookupAlbums(`lidarr:${foreignAlbumId}`)).find((a) => String(a.foreignAlbumId) === foreignAlbumId);
    if (!album) return null;
    const p = await this.profileIds();
    const artists = await this.list<RawArtist>("/api/v1/artist", { query: { mbId: album.artist?.foreignArtistId } });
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
    await this.request("POST", "/api/v1/album", { body: { ...album, monitored: true, anyReleaseOk: true, artist, addOptions: { searchForNewAlbum: false } } });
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
  private async searchFormerName(album: RawAlbum): Promise<Pick<AddAlbumResult, "formerName" | "pushedRelease">> {
    if (!this.prowlarr) return {};
    const artistId = Number(album.artistId ?? album.artist?.id);
    const artist = artistId ? await this.request<RawArtist | null>("GET", `/api/v1/artist/${artistId}`).catch(() => null) : null;
    const former = formerName(artist?.disambiguation);
    if (!former) return {};
    const found = await this.prowlarr.searchMusic(`${former} ${album.title}`).catch(() => []);
    const best = pickRelease(found, String(album.title));
    if (!best) return { formerName: clean(former, 80), pushedRelease: null };
    // Lidarr answers "approved" even when sending to the download client fails: check its history for the grab.
    const grabbed = async () => (await this.list<RawHistory>("/api/v1/history/artist", { query: { artistId } }).catch(() => [])).filter((e) => e.eventType === "grabbed");
    const before = new Set((await grabbed()).map((e) => e.id));
    const pushed = await this.request<RawPushResult | (RawPushResult | null)[] | null>("POST", "/api/v1/release/push", {
      body: {
        title: best.title,
        magnetUrl: best.magnetUrl,
        downloadUrl: best.downloadUrl ?? best.magnetUrl,
        protocol: "torrent",
        publishDate: best.publishDate,
        size: best.size,
        seeders: best.seeders,
        indexer: best.indexer,
        albumId: album.id,
      },
    });
    const ok = (Array.isArray(pushed) ? pushed : [pushed]).some((x) => x?.approved) && (await grabbed()).some((e) => !before.has(e.id) && e.sourceTitle === best.title);
    return { formerName: clean(former, 80), pushedRelease: ok ? clean(best.title, 160) : null };
  }

  /** Album wanted = artist monitored (new releases stay off) + album monitored; then search for it. */
  private async monitorAndSearch(album: RawAlbum): Promise<void> {
    const artistId = Number(album.artistId ?? album.artist?.id);
    if (artistId) {
      const a = await this.request<RawArtist | null>("GET", `/api/v1/artist/${artistId}`);
      if (a && (!a.monitored || a.monitorNewItems !== "none")) {
        await this.request("PUT", `/api/v1/artist/${artistId}`, { body: { ...a, monitored: true, monitorNewItems: "none" } });
      }
    }
    await this.request("PUT", "/api/v1/album/monitor", { body: { albumIds: [album.id], monitored: true } });
    await this.request("POST", "/api/v1/command", { body: { name: "AlbumSearch", albumIds: [album.id] } });
  }

  async queue(): Promise<QueueItem[]> {
    const r = await this.request<{ records?: RawQueueRecord[] } | null>("GET", "/api/v1/queue", { query: { pageSize: 100, includeArtist: "true", includeAlbum: "true" } });
    return normalizeQueue("lidarr", r?.records ?? []);
  }
}
