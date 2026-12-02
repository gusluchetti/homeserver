import { describe, expect, test } from "bun:test";
import { RadarrClient, SonarrClient } from "../src/clients/arr.js";
import { HttpError } from "../src/clients/http.js";
import { JellyfinClient } from "../src/clients/jellyfin.js";
import { availability, SeerrClient } from "../src/clients/seerr.js";
import { clean } from "../src/sanitize.js";
import { fx, mockFetch } from "./helpers.js";

const KEY = "super-secret-key";
const opts = (fetch: ReturnType<typeof mockFetch>) => ({ baseUrl: "http://svc:1", apiKey: KEY, fetch });

describe("sanitize", () => {
  test("flattens control characters and truncates", () => {
    expect(clean("a\nb\u0000c\t d")).toBe("a b c d");
    expect(clean("x".repeat(300), 50)).toHaveLength(50);
    expect(clean(null)).toBe("");
  });
});

describe("Seerr", () => {
  const f = mockFetch({
    "GET /api/v1/search": fx("seerr-search-monster"),
    "GET /api/v1/tv/30981": fx("seerr-tv-monster"),
    "GET /api/v1/movie/261392": fx("seerr-movie"),
    "POST /api/v1/request": { id: 7, status: 2 },
  });
  const seerr = new SeerrClient(opts(f));

  test("search returns at most 8 compact candidates with anime flag and status", async () => {
    const r = await seerr.search("Monster");
    expect(r.length).toBeLessThanOrEqual(8);
    const m = r.find((c) => c.tmdbId === 30981)!;
    expect(m).toMatchObject({ type: "tv", title: "Monster", year: 2004, anime: true, status: "partially_available" });
    expect(m.overview.length).toBeLessThanOrEqual(200);
    expect(r.find((c) => c.tmdbId === 41974)!.anime).toBe(false); // Monster High: animation but English
    expect(r.every((c) => c.type === "movie" || c.type === "tv")).toBe(true);
  });

  test("search sends the API key as a header, never in the URL", async () => {
    await seerr.search("Monster");
    const c = f.calls.at(-1)!;
    expect(c.headers["X-Api-Key"]).toBe(KEY);
    expect(JSON.stringify(c.query)).not.toContain(KEY);
  });

  test("type filter", async () => {
    const r = await seerr.search("Monster", "movie");
    expect(r.length).toBeGreaterThan(0);
    expect(r.every((c) => c.type === "movie")).toBe(true);
  });

  test("details exposes seasons and media info; unknown ids give null", async () => {
    const d = (await seerr.details("tv", 30981))!;
    expect(d.seasons.map((s) => s.seasonNumber)).toContain(1);
    expect(d.mediaInfo?.status).toBe(4);
    expect(await seerr.details("tv", 999)).toBeNull();
  });

  test("createRequest posts seasons only for tv", async () => {
    await seerr.createRequest("tv", 30981, [1]);
    expect(f.calls.at(-1)!.body).toEqual({ mediaType: "tv", mediaId: 30981, seasons: [1] });
    await seerr.createRequest("movie", 261392);
    expect(f.calls.at(-1)!.body).toEqual({ mediaType: "movie", mediaId: 261392 });
  });

  test("availability mapping", () => {
    expect([1, 2, 3, 4, 5, undefined].map(availability)).toEqual(["not_requested", "requested", "requested", "partially_available", "available", "not_requested"]);
  });
});

describe("Sonarr / Radarr", () => {
  test("series lookup filters by tmdbId client-side (Sonarr ignores the query param)", async () => {
    const sonarr = new SonarrClient(opts(mockFetch({ "GET /api/v3/series": fx("sonarr-series") })));
    const s = (await sonarr.seriesByTmdb(30981))!;
    expect(s.title).toBe("Monster");
    expect(s.seriesType).toBe("anime");
    expect(s.missing).toBe(s.episodeCount - s.episodeFileCount);
    expect(await sonarr.seriesByTmdb(1)).toBeNull();
  });

  test("queue normalisation: progress, episode label, warnings", async () => {
    const sonarr = new SonarrClient(opts(mockFetch({ "GET /api/v3/queue": fx("sonarr-queue") })));
    const q = await sonarr.queue();
    expect(q).toHaveLength(1);
    expect(q[0]).toMatchObject({ source: "sonarr", title: "Monster S01E03", seriesId: 49 });
    expect(q[0]!.progressPct).toBe(84);
  });

  test("queue surfaces status messages as a warning", async () => {
    const radarr = new RadarrClient(
      opts(
        mockFetch({
          "GET /api/v3/queue": { records: [{ title: "Some.Movie.2020", status: "completed", trackedDownloadStatus: "warning", size: 100, sizeleft: 0, movieId: 3, movie: { title: "Some Movie" }, statusMessages: [{ title: "x", messages: ["No files found are eligible for import"] }] }] },
        }),
      ),
    );
    const [item] = await radarr.queue();
    expect(item).toMatchObject({ title: "Some Movie", progressPct: 100, status: "completed (warning)" });
    expect(item!.warning).toContain("eligible for import");
  });

  test("radarr lookups and search command", async () => {
    const f = mockFetch({ "GET /api/v3/movie": [], "POST /api/v3/command": {} });
    const radarr = new RadarrClient(opts(f));
    expect(await radarr.movieByTmdb(261392)).toBeNull();
    await radarr.searchMovie(5);
    expect(f.calls.at(-1)!.body).toEqual({ name: "MoviesSearch", movieIds: [5] });
  });

  test("sonarr search command", async () => {
    const f = mockFetch({ "POST /api/v3/command": {} });
    await new SonarrClient(opts(f)).searchSeries(49);
    expect(f.calls.at(-1)!.body).toEqual({ name: "SeriesSearch", seriesId: 49 });
  });
});

describe("Jellyfin", () => {
  test("recently added groups episodes by show", async () => {
    const jf = new JellyfinClient(opts(mockFetch({ "GET /Items": fx("jellyfin-recent") })));
    const r = await jf.recentlyAdded(5);
    expect(r.length).toBeLessThanOrEqual(5);
    const titles = r.map((x) => x.title);
    expect(new Set(titles).size).toBe(titles.length); // one row per show
    expect(r.some((x) => x.type === "Series" && /episode/.test(x.detail))).toBe(true);
  });

  test("now playing only lists sessions that are playing something", async () => {
    const sessions = fx("jellyfin-sessions");
    expect(await new JellyfinClient(opts(mockFetch({ "GET /Sessions": sessions }))).nowPlaying()).toEqual([]);
    sessions.push({ UserName: "alice", DeviceName: "Living room TV", Client: "Jellyfin Web", PlayState: { IsPaused: true }, NowPlayingItem: { Name: "Downfall", SeriesName: "Monster" } });
    const r = await new JellyfinClient(opts(mockFetch({ "GET /Sessions": sessions }))).nowPlaying();
    expect(r).toEqual([{ user: "alice", device: "Living room TV", client: "Jellyfin Web", playing: "Monster - Downfall", paused: true }]);
  });

  test("library lookup matches anime by title+year when no TMDB id, and counts episodes", async () => {
    const f = mockFetch({
      "GET /Items": (u: URL) => (u.searchParams.has("ParentId") ? fx("jellyfin-episodes-monster") : fx("jellyfin-search-monster")),
    });
    const r = await new JellyfinClient(opts(f)).findInLibrary("tv", { tmdbId: 30981, titles: ["Monster", "MONSTER"], year: 2004 });
    expect(r).toEqual({ inLibrary: true, episodes: 1, seasons: [], matchedBy: "title" });
  });

  test("library lookup counts episodes per season, only ones with files", async () => {
    let asked: URL | undefined;
    const f = mockFetch({
      "GET /Items": (u: URL) => {
        if (!u.searchParams.has("ParentId")) return fx("jellyfin-search-monster");
        asked = u;
        return { Items: [5, 5, 5, 1].map((n, i) => ({ Id: String(i), ParentIndexNumber: n })), TotalRecordCount: 4 };
      },
    });
    const r = await new JellyfinClient(opts(f)).findInLibrary("tv", { tmdbId: 30981, titles: ["Monster"], year: 2004 });
    expect(asked!.searchParams.get("IsMissing")).toBe("false");
    expect(r.seasons).toEqual([{ season: 1, episodes: 1 }, { season: 5, episodes: 3 }]);
  });

  test("library lookup prefers the TMDB id and does not match a different year", async () => {
    const f = mockFetch({ "GET /Items": fx("jellyfin-search-pingpong") });
    const jf = new JellyfinClient(opts(f));
    expect((await jf.findInLibrary("tv", { tmdbId: 60811, titles: ["Ping Pong the Animation"], year: 2014 })).matchedBy).toBe("tmdb");
    const none = await new JellyfinClient(opts(mockFetch({ "GET /Items": fx("jellyfin-search-monster") }))).findInLibrary("tv", { tmdbId: 1, titles: ["Monster"], year: 1999 });
    expect(none.inLibrary).toBe(false);
  });
});

describe("errors", () => {
  test("HTTP errors and network failures become HttpError without leaking secrets", async () => {
    const bad = new SeerrClient(opts(mockFetch({ "GET /api/v1/search": new Response("boom " + KEY, { status: 500 }) })));
    const e1 = await bad.search("x").catch((e) => e);
    expect(e1).toBeInstanceOf(HttpError);
    expect(e1.message).toBe("Seerr returned HTTP 500");
    expect(e1.message).not.toContain(KEY);

    const down = new SeerrClient({ baseUrl: "http://svc:1", apiKey: KEY, fetch: (async () => { throw new Error("ECONNREFUSED " + KEY); }) as any });
    const e2 = await down.search("x").catch((e) => e);
    expect(e2.message).toBe("Seerr is unreachable");
  });
});
