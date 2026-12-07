/** Movies and series: search, request, status, queue, retry. */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { QueueItem } from "../clients/arr.js";
import { Catalog, type MediaType, type TitleDetails } from "../clients/catalog.js";
import type { LibraryMatch } from "../clients/jellyfin.js";
import { attempt, cfg, label, now, overLimit, pickTitle, refuse, s, todaysRequests, typeEnum, UNTRUSTED, upsert, type Deps, type Exec, type Outcome } from "./core.js";

export const RETRY_COOLDOWN_SEC = 10 * 60;
const SHOWN_QUEUE_ITEMS = 25;

// ---- library presence (Jellyfin + Sonarr/Radarr) ------------------------------------------------

type SeasonCount = { season: number; have: number; total?: number };
type LibraryState = {
  inLibrary: boolean;
  /** Everything asked about (whole show, or the given seasons) is already on disk or in Jellyfin. */
  complete: boolean;
  label: string;
  /** Services that could not be reached; presence is then unknown rather than "absent". */
  unavailable: string[];
};
type TitleRef = { tmdbId: number; type: MediaType; title: string; originalTitle: string; year: number | null; seasons?: { seasonNumber: number; episodeCount?: number }[] };

/** Episodes present per season, merged from Jellyfin and Sonarr (max of the two); totals come from Sonarr. Specials (season 0) are ignored. */
function mergeSeasons(ref: NonNullable<TitleRef["seasons"]>, sonarr: { season: number; downloaded: number; total: number }[], jellyfin: { season: number; episodes: number }[]): SeasonCount[] {
  const map = new Map<number, SeasonCount>();
  const at = (n: number) => upsert(map, n, (): SeasonCount => ({ season: n, have: 0 }));
  for (const x of ref) if (x.seasonNumber > 0 && x.episodeCount) at(x.seasonNumber).total = x.episodeCount;
  for (const x of sonarr.filter((y) => y.season > 0)) {
    const e = at(x.season);
    e.have = Math.max(e.have, x.downloaded);
    if (x.total) e.total = x.total;
  }
  for (const x of jellyfin.filter((y) => y.season > 0)) at(x.season).have = Math.max(at(x.season).have, x.episodes);
  return [...map.values()].sort((a, b) => a.season - b.season);
}

function seriesLabel(seasons: SeasonCount[], jellyfinOnly: number, tracked: boolean): string {
  const present = seasons.filter((x) => x.have > 0).map((x) => `S${x.season} ${x.have}${x.total ? `/${x.total}` : ""}`).join(", ");
  if (present) return `in library (${present})`;
  if (jellyfinOnly) return `in library (${jellyfinOnly} eps)`;
  return tracked ? "tracked in Sonarr, nothing downloaded yet" : "not in library";
}

function movieLabel(inLibrary: boolean, tracked: boolean): string {
  if (inLibrary) return "in library";
  return tracked ? "requested, not downloaded yet" : "not in library";
}

async function libraryState(deps: Deps, t: TitleRef, wantedSeasons: number[] = []): Promise<LibraryState> {
  const jf = await attempt(deps.jellyfin.findInLibrary(t.type, { tmdbId: t.tmdbId, titles: [t.title, t.originalTitle], year: t.year }));
  const state = t.type === "movie" ? await movieLibrary(deps, t, jf) : await seriesLibrary(deps, t, jf, wantedSeasons);
  return jf ? state : { ...state, unavailable: ["jellyfin", ...state.unavailable] };
}

async function movieLibrary(deps: Deps, t: TitleRef, jf: LibraryMatch | undefined): Promise<LibraryState> {
  const m = await attempt(deps.radarr.movieByTmdb(t.tmdbId));
  const inLibrary = !!jf?.inLibrary || !!m?.hasFile;
  return { inLibrary, complete: inLibrary, label: movieLabel(inLibrary, !!m), unavailable: m === undefined ? ["radarr"] : [] };
}

async function seriesLibrary(deps: Deps, t: TitleRef, jf: LibraryMatch | undefined, wantedSeasons: number[]): Promise<LibraryState> {
  const series = await attempt(deps.sonarr.seriesByTmdb(t.tmdbId));
  const seasons = mergeSeasons(t.seasons ?? [], series?.seasons ?? [], jf?.seasons ?? []);
  // Without per-season data from Jellyfin (older servers), fall back to its show-level count.
  const jellyfinOnly = jf?.inLibrary && !jf.seasons?.length ? (jf.episodes ?? 0) : 0;
  return {
    inLibrary: seasons.some((x) => x.have > 0) || jellyfinOnly > 0,
    complete: isComplete(seasons, wantedSeasons),
    label: seriesLabel(seasons, jellyfinOnly, !!series),
    unavailable: series === undefined ? ["sonarr"] : [],
  };
}

/** Every season asked about (all of them when none is named) has all its episodes. */
function isComplete(seasons: SeasonCount[], wanted: number[]): boolean {
  const scope = wanted.length ? seasons.filter((x) => wanted.includes(x.season)) : seasons;
  return scope.length > 0 && scope.every((x) => !!x.total && x.have >= x.total) && (!wanted.length || scope.length === wanted.length);
}

// ---- search_media ---------------------------------------------------------------------------------

async function searchMedia(deps: Deps, args: { query: string; type?: MediaType | undefined }): Promise<Outcome> {
  const found = await new Catalog(deps.sonarr, deps.radarr).search(args.query, args.type);
  const results = await Promise.all(
    found.map(async ({ tracked: _tracked, ...c }) => {
      const lib = await libraryState(deps, { tmdbId: c.tmdbId, type: c.type, title: c.title, originalTitle: c.originalTitle, year: c.year });
      return { ...c, library: lib.label, inLibrary: lib.inLibrary, libraryComplete: lib.complete };
    }),
  );
  const have = results.filter((r) => r.inLibrary).length;
  const q = args.query.slice(0, 60);
  return {
    summary: results.length ? `${results.length} candidate${s(results.length)} for "${q}"${have ? `; ${have} already in the library` : ""}.` : `No results for "${q}".`,
    data: { results },
  };
}

// ---- request_media --------------------------------------------------------------------------------

type SeasonsArg = "all" | "latest" | number[] | undefined;
type RequestArgs = { tmdbId: number; type: MediaType; seasons?: SeasonsArg; pickRelease?: boolean | undefined };
/** What is left to request: the seasons (series) or the whole movie; or the refusal when nothing is. */
type Wanted = { ok: true; seasons?: number[] } | { ok: false; outcome: Outcome };

/** The season numbers a request means, or why it cannot be met. */
function seasonsToRequest(details: TitleDetails, want: SeasonsArg): number[] | string {
  const real = details.seasons.map((x) => x.seasonNumber).filter((n) => n > 0).sort((a, b) => a - b);
  const latest = real.at(-1);
  if (latest === undefined) return "This series has no regular seasons listed yet.";
  if (want === "latest") return [latest];
  if (!Array.isArray(want)) return real;
  const unknown = want.filter((n) => !real.includes(n));
  return unknown.length ? `Season(s) ${unknown.join(", ")} do not exist. Available seasons: ${real.join(", ")}.` : [...new Set(want)].sort((a, b) => a - b);
}

/** Already requested = already monitored in Sonarr/Radarr (downloading, waiting for a release, or done). */
async function stillWanted(deps: Deps, args: RequestArgs, details: TitleDetails): Promise<Wanted> {
  const hint = "Use get_status, or retry_search if it is stuck.";
  if (args.type === "movie") {
    const m = await deps.radarr.movieByTmdb(args.tmdbId);
    if (!m?.monitored) return { ok: true };
    return {
      ok: false,
      outcome: { summary: `${label(details)} is already requested (monitored in Radarr${m.hasFile ? ", downloaded" : ""}). ${hint}`, data: { title: details.title, state: m.hasFile ? "available" : "requested" }, status: "refused" },
    };
  }
  const wanted = seasonsToRequest(details, args.seasons);
  if (typeof wanted === "string") return { ok: false, outcome: refuse("bad_seasons", wanted) };
  const series = await deps.sonarr.seriesByTmdb(args.tmdbId);
  const monitored = new Set((series?.monitored ? series.seasons : []).filter((x) => x.monitored).map((x) => x.season));
  const seasons = wanted.filter((n) => !monitored.has(n));
  if (seasons.length) return { ok: true, seasons };
  return { ok: false, outcome: { summary: `${label(details)} is already requested for those seasons (monitored in Sonarr). ${hint}`, data: { title: details.title, state: "requested" }, status: "refused" } };
}

async function requestMedia(deps: Deps, args: RequestArgs): Promise<Outcome> {
  const details = await new Catalog(deps.sonarr, deps.radarr).details(args.type, args.tmdbId);
  if (!details) return refuse("not_found", `No ${args.type} with TMDB id ${args.tmdbId} was found.`);
  const name = label(details);
  const arr = args.type === "tv" ? "Sonarr" : "Radarr";

  const wanted = await stillWanted(deps, args, details);
  if (!wanted.ok) return wanted.outcome;
  const { seasons } = wanted;
  const lib = await libraryState(deps, { ...details, type: args.type }, seasons);
  if (lib.complete) {
    const what = seasons ? `season${s(seasons.length)} ${seasons.join(", ")} of ${name} ${seasons.length === 1 ? "is" : "are"}` : `${name} is`;
    return { summary: `${what} already fully in the library (${lib.label}). Nothing to do.`, data: { title: details.title, state: "in_library", library: lib.label }, status: "refused" };
  }
  const over = args.pickRelease ? null : overLimit(deps, `, or add it in ${arr} directly`);
  if (over) return over;

  const search = !args.pickRelease;
  const added = seasons
    ? await deps.sonarr.add({ tmdbId: args.tmdbId, seasons, allSeasons: args.seasons === undefined || args.seasons === "all", target: await deps.sonarr.addTarget(details.anime), search })
    : await deps.radarr.add(args.tmdbId, await deps.radarr.addTarget(details.anime), search);
  if (!added) return refuse("not_found_in_arr", `${arr} could not add ${name}${args.type === "tv" ? " (it needs a TVDB entry)" : ""}.`);

  return requested(deps, { name, arr, pickRelease: !!args.pickRelease, isNew: added.added, seasons }, { title: details.title, year: details.year, type: args.type, anime: details.anime, seasons: seasons ?? null, added: added.added });
}

function requested(deps: Deps, o: { name: string; arr: string; pickRelease: boolean; isNew: boolean; seasons: number[] | undefined }, data: Record<string, unknown>): Outcome {
  const what = o.seasons ? ` (season${s(o.seasons.length)} ${o.seasons.join(", ")})` : "";
  if (!o.pickRelease) return { summary: `Requested ${o.name}${what}; ${o.arr} is searching now. get_status shows progress.`, data: { ...data, usedToday: todaysRequests(deps) + 1, dailyLimit: deps.dailyRequestLimit } };
  const next = o.seasons?.length === 1 ? ` with season ${o.seasons[0]}` : "";
  return { summary: `${o.isNew ? "Added" : "Updated"} ${o.name}${what} in ${o.arr} without searching; nothing is downloading. Call list_releases${next} to see the options.`, data: { ...data, onHold: true } };
}

// ---- get_status / get_queue -----------------------------------------------------------------------

const shown = ({ seriesId: _seriesId, movieId: _movieId, ...rest }: QueueItem) => rest;
type ShownQueueItem = ReturnType<typeof shown>;
/** A title as Sonarr/Radarr has it; `reached` is false when the service did not answer. */
type Tracked = { reached: boolean; info: { service: "Sonarr" | "Radarr"; monitored: boolean; arr: Record<string, unknown>; progress: string; queue: ShownQueueItem[] } | null };

async function trackedSeries(deps: Deps, tmdbId: number): Promise<Tracked> {
  const [series, queue] = [await attempt(deps.sonarr.seriesByTmdb(tmdbId)), await attempt(deps.sonarr.queue())];
  const reached = series !== undefined && queue !== undefined;
  if (!series) return { reached, info: null };
  const regular = series.seasons.filter((x) => x.season > 0);
  const mon = regular.filter((x) => x.monitored).map((x) => x.season);
  return {
    reached,
    info: {
      service: "Sonarr",
      monitored: series.monitored,
      arr: { service: "sonarr", seriesType: series.seriesType, monitored: series.monitored, episodes: series.episodeCount, downloaded: series.episodeFileCount, missing: series.missing, seasons: regular.map((x) => ({ season: x.season, monitored: x.monitored, downloaded: x.downloaded, total: x.total })) },
      progress: `${series.episodeFileCount}/${series.episodeCount} monitored episodes downloaded${mon.length ? ` (monitoring season${s(mon.length)} ${mon.join(", ")})` : ""}`,
      queue: (queue ?? []).filter((i) => i.seriesId === series.id).map(shown),
    },
  };
}

async function trackedMovie(deps: Deps, tmdbId: number): Promise<Tracked> {
  const [movie, queue] = [await attempt(deps.radarr.movieByTmdb(tmdbId)), await attempt(deps.radarr.queue())];
  const reached = movie !== undefined && queue !== undefined;
  if (!movie) return { reached, info: null };
  return {
    reached,
    info: {
      service: "Radarr",
      monitored: movie.monitored,
      arr: { service: "radarr", monitored: movie.monitored, downloaded: movie.hasFile },
      progress: movie.hasFile ? "downloaded" : "not downloaded yet",
      queue: (queue ?? []).filter((i) => i.movieId === movie.id).map(shown),
    },
  };
}

function requestState(info: Tracked["info"]): string {
  if (!info) return "not requested";
  return info.monitored ? "requested" : `in ${info.service} but unmonitored`;
}

function inJellyfin(jf: LibraryMatch | undefined): string {
  if (!jf?.inLibrary) return "not in Jellyfin yet";
  const perSeason = (jf.seasons ?? []).filter((x) => x.season > 0).map((x) => `S${x.season}: ${x.episodes}`).join(", ");
  const episodes = perSeason || (jf.episodes === undefined ? "" : String(jf.episodes));
  return `playable in Jellyfin${episodes ? ` (${episodes} episodes)` : ""}`;
}

async function getStatus(deps: Deps, args: { tmdbId?: number | undefined; type?: MediaType | undefined; query?: string | undefined }): Promise<Outcome> {
  const p = await pickTitle(deps, args);
  if (p.kind === "outcome") return p.outcome;
  const { tmdbId, type, details } = p;
  const jf = await attempt(deps.jellyfin.findInLibrary(type, { tmdbId, titles: [details.title, details.originalTitle], year: details.year }));
  const { reached, info } = type === "tv" ? await trackedSeries(deps, tmdbId) : await trackedMovie(deps, tmdbId);
  const unavailable = [jf ? "" : "jellyfin", reached ? "" : ARR[type]].filter(Boolean);
  const parts = [requestState(info), ...progress(info), inJellyfin(jf)];
  return {
    summary: `${label(details)} [${type}]: ${parts.join("; ")}.${unavailable.length ? ` (Could not reach: ${unavailable.join(", ")}.)` : ""}`,
    data: { tmdbId, type, title: details.title, year: details.year, anime: details.anime, requested: !!info?.monitored, arr: info?.arr ?? null, queue: info?.queue ?? [], jellyfin: jf ?? null, unavailable },
  };
}

const ARR = { tv: "sonarr", movie: "radarr" } as const;

/** Download progress and what is in the queue, when there is any. */
function progress(info: Tracked["info"]): string[] {
  const queue = info?.queue ?? [];
  const downloading = queue.length ? [`${queue.length} downloading (${Math.round(queue.reduce((a, i) => a + i.progressPct, 0) / queue.length)}% avg)`] : [];
  return [...(info?.progress ? [info.progress] : []), ...downloading];
}

async function getQueue(deps: Deps): Promise<Outcome> {
  const [sonarr, radarr, lidarr] = await Promise.all([attempt(deps.sonarr.queue()), attempt(deps.radarr.queue()), attempt(deps.lidarr.queue())]);
  const unavailable = [sonarr ? null : "sonarr", radarr ? null : "radarr", lidarr ? null : "lidarr"].filter(Boolean);
  const all = [...(sonarr ?? []), ...(radarr ?? []), ...(lidarr ?? [])];
  const items = all.slice(0, SHOWN_QUEUE_ITEMS).map(shown);
  const warnings = all.filter((i) => i.warning).length;
  const head = all.length ? `${all.length} download${s(all.length)} in progress${warnings ? `, ${warnings} with warnings` : ""}.` : "Nothing is downloading right now.";
  return { summary: unavailable.length ? `${head} (Could not reach: ${unavailable.join(", ")}.)` : head, data: { total: all.length, shown: items.length, items, unavailable } };
}

// ---- retry_search ---------------------------------------------------------------------------------

async function retrySearch(deps: Deps, args: { tmdbId: number; type?: MediaType | undefined }): Promise<Outcome> {
  const p = await pickTitle(deps, args);
  if (p.kind === "outcome") return p.outcome;
  const recent = deps.db
    .query<{ n: number }, [number, number]>("SELECT COUNT(*) AS n FROM audit WHERE tool = 'retry_search' AND status = 'ok' AND ts > ? AND json_extract(args_json, '$.tmdbId') = ?")
    .get(Math.floor(now(deps).getTime() / 1000) - RETRY_COOLDOWN_SEC, args.tmdbId);
  if (recent && recent.n > 0) return refuse("cooldown", "A search for this title was triggered less than 10 minutes ago. Give it a little time.");

  if (p.type === "tv") {
    const series = await deps.sonarr.seriesByTmdb(args.tmdbId);
    if (!series) return refuse("not_in_sonarr", `${p.details.title} is not in Sonarr yet. Request it first (it may still be awaiting approval).`);
    await deps.sonarr.searchSeries(series.id);
    return { summary: `Triggered a new search for missing episodes of ${series.title}.`, data: { title: series.title, missing: series.missing } };
  }
  const movie = await deps.radarr.movieByTmdb(args.tmdbId);
  if (!movie) return refuse("not_in_radarr", `${p.details.title} is not in Radarr yet. Request it first (it may still be awaiting approval).`);
  if (movie.hasFile) return { summary: `${movie.title} is already downloaded.`, data: { title: movie.title, hasFile: true }, status: "refused" };
  await deps.radarr.searchMovie(movie.id);
  return { summary: `Triggered a new search for ${movie.title}.`, data: { title: movie.title } };
}

// ---- registration ---------------------------------------------------------------------------------

const titleInput = { tmdbId: z.number().int().positive().optional(), type: typeEnum.optional(), query: z.string().min(1).max(200).optional() };

export function registerMediaTools(server: McpServer, deps: Deps, exec: Exec): void {
  server.registerTool(
    "search_media",
    cfg(
      "Search movies and series",
      "Search movies (Radarr, TMDB data) and TV series (Sonarr, TVDB data), anime included. Returns up to 8 candidates, series and movies interleaved, each list in its own relevance order, with tmdbId, type, year, anime flag, short overview, and `library`: checked against Jellyfin and Sonarr/Radarr, e.g. \"in library (S1 25/25, S5 13/25)\" or \"tracked in Sonarr, nothing downloaded yet\". Series list their season numbers as Sonarr numbers them (TVDB), which is what request_media and list_releases use; for anime this can differ from other sites, so when the user names a season by number from elsewhere or by arc, say which Sonarr season you think it is. Use this before request_media." +
        UNTRUSTED,
      { query: z.string().min(1).max(200), type: typeEnum.optional() },
      "read",
    ),
    (args) => exec("search_media", args, () => searchMedia(deps, args)),
  );
  server.registerTool(
    "request_media",
    cfg(
      "Request a movie or series",
      "Add a movie or series to Radarr/Sonarr and search for it right away, so it is downloaded and shows up in Jellyfin. Anime is routed automatically. For series, seasons defaults to all; pass \"latest\" or a list of season numbers (Sonarr's numbering, as search_media lists them). Refuses titles that are already requested (monitored in Sonarr/Radarr), available, or fully present in Jellyfin or Sonarr/Radarr, and enforces a daily limit. Only call after search_media identified the right title; ask the user when several candidates are plausible (remakes, separate seasons, movie vs series). " +
        "pickRelease=true: when the user wants to see or choose the release first. The title is added the same way but nothing is searched or downloaded; then call list_releases and grab_release. Does not count toward the daily limit (the grab does).",
      {
        tmdbId: z.number().int().positive(),
        type: typeEnum,
        seasons: z.union([z.enum(["all", "latest"]), z.array(z.number().int().min(1).max(100)).min(1).max(100)]).optional(),
        pickRelease: z.boolean().optional(),
      },
      "write",
    ),
    (args) => exec("request_media", args, () => requestMedia(deps, args)),
  );
  server.registerTool(
    "get_status",
    cfg(
      "Check a title's status",
      "End-to-end state of one title: whether it is requested, Sonarr/Radarr monitored and missing counts, download progress and ETA, and whether it is playable in Jellyfin. Pass tmdbId (with type if known) or a text query." + UNTRUSTED,
      titleInput,
      "read",
    ),
    (args) => exec("get_status", args, () => getStatus(deps, args)),
  );
  server.registerTool(
    "get_queue",
    cfg("What is downloading", "Everything currently downloading across Sonarr, Radarr and Lidarr (music): title, progress, ETA, status and warnings." + UNTRUSTED, {}, "read"),
    (args) => exec("get_queue", args, () => getQueue(deps)),
  );
  server.registerTool(
    "retry_search",
    cfg(
      "Retry the download search",
      "Ask Sonarr (series) or Radarr (movie) to search again for missing episodes or the movie. Use when a requested title is stuck with nothing downloading. Limited to once per title every 10 minutes. The title must already be requested.",
      { tmdbId: z.number().int().positive(), type: typeEnum.optional() },
      "act",
    ),
    (args) => exec("retry_search", args, () => retrySearch(deps, args)),
  );
}
