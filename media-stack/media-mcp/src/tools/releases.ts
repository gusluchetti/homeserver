/** Release picking: list the releases for a title (list_releases) and send the one the user chose (grab_release). */
import type { Database } from "bun:sqlite";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { flagScore, profileFit, releaseOptions, type ParsedRelease, type ProfileRules, type RawRelease, type ReleaseKey, type SeriesInfo } from "../clients/arr.js";
import type { MediaType } from "../clients/catalog.js";
import { HttpError } from "../clients/http.js";
import type { TvRelease } from "../clients/prowlarr.js";
import { attempt, cfg, label, now, overLimit, pickTitle, refuse, todaysRequests, typeEnum, UNTRUSTED, upsert, type Deps, type Exec, type Outcome, type Picked } from "./core.js";

/** Sonarr/Radarr keep interactive-search results for 30 minutes; refs older than this must be listed again. */
export const RELEASE_LIST_TTL_MS = 25 * 60 * 1000;
const RELEASE_RESULT_TTL_MS = 15 * 60 * 1000;
/** A release search answers within this, counted from the start of the tool call. */
export const SEARCH_BUDGET_MS = 20_000;
/** Kept back from the budget for parsing and ranking once the indexers have answered. */
const PARSE_RESERVE_MS = 3_000;
/** Most releases one search runs through Sonarr's parser (most seeded first; a parse takes a few ms). */
export const MAX_PARSED = 500;
/** Text queries per search. Prowlarr runs the queries for one indexer one after another (rate limits), so each extra one adds seconds. */
const MAX_QUERIES = 4;
/** A name with no season or episodes is read as the whole season only from this size per episode up (keeps out specials and samples). */
const MIN_BATCH_BYTES_PER_EPISODE = 100e6;
/** Names that are something else than the series' episodes: a season or episode marker, or a movie, special or extra. */
const NOT_A_SEASONLESS_BATCH =
  /\bS\d{1,2}(?:E\d+)?\b|\bseason\b|\bep(?:isode)?s?\b|\b\d{1,4}\s*[-~]\s*\d{1,4}\b|\b(?:the\s+)?movie\b|\bfilm\b|\bgekijou?ban\b|\bOVAs?\b|\bONAs?\b|\bspecials?\b|\bsession\s*xx\b|\bOST\b|\bsoundtrack\b|\bmusic\b|\bartbook\b|\bscans?\b|\bmanga\b|\blive[\s.-]?action\b|\bNF\b|\bnetflix\b/i;

const nowMs = (deps: Deps): number => now(deps).getTime();
const releaseKey = (type: MediaType, tmdbId: number) => `${type}:${tmdbId}`;
const words = (t: string) => t.replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const season2 = (n: number) => `S${String(n).padStart(2, "0")}`;
const isApproved = (r: RawRelease): boolean => !!r.approved || (!r.rejected && !(r.rejections ?? []).length);

// ---- state kept between calls ---------------------------------------------------------------------

/**
 * Releases shown by list_releases, per title, so grab_release can only send something the user saw.
 * Tool calls are stateless (fresh deps per HTTP request), so the lists hang off the long-lived database handle.
 */
type Shown = Map<string, { at: number; season: number | null; keys: ReleaseKey[] }>;
const shownByDb = new WeakMap<Database, Shown>();
const shownFor = (deps: Deps): Shown => upsert(shownByDb, deps.db, (): Shown => new Map());

/**
 * Radarr's live searches for movies, per title. Usually a few seconds; when Radarr takes longer than the search
 * budget, the search keeps running after list_releases answers "still searching" and the next call picks up its
 * result. Finished results are reused while Radarr can still grab from them.
 */
type MovieSearch = { promise: Promise<RawRelease[]>; done?: { raw: RawRelease[]; at: number } };
const searchesByDb = new WeakMap<Database, Map<string, MovieSearch>>();
const searchesFor = (deps: Deps): Map<string, MovieSearch> => upsert(searchesByDb, deps.db, () => new Map<string, MovieSearch>());
const finished = (x: MovieSearch) => x.done;

/** Drop the stored list and search results for a title (after a grab, or when Radarr's cache dropped them). */
function forgetReleases(deps: Deps, key: string): void {
  shownFor(deps).delete(key);
  searchesFor(deps).delete(key);
}

type Found = { state: "pending" } | { state: "done"; raw: RawRelease[]; doneAt: number };

function startMovieSearch(deps: Deps, key: string, movieId: number): MovieSearch {
  const map = searchesFor(deps);
  const fresh: MovieSearch = { promise: Promise.resolve([]) };
  fresh.promise = deps.radarr.rawReleases(movieId).then(
    (raw) => {
      fresh.done = { raw, at: nowMs(deps) };
      return raw;
    },
    (e: unknown) => {
      if (map.get(key) === fresh) map.delete(key); // a failed search is not cached; the next call retries
      throw e;
    },
  );
  fresh.promise.catch(() => undefined); // nobody may be waiting when it fails
  map.set(key, fresh);
  return fresh;
}

/** Radarr's search for a movie, waited on until `deadline`; pending when it is still running then. */
async function movieSearch(deps: Deps, tmdbId: number, movieId: number, deadline: number): Promise<Found> {
  const key = releaseKey("movie", tmdbId);
  const cached = searchesFor(deps).get(key);
  const stale = cached?.done !== undefined && nowMs(deps) - cached.done.at > RELEASE_RESULT_TTL_MS;
  const search = cached && !stale ? cached : startMovieSearch(deps, key, movieId);
  if (search.done) return { state: "done", raw: search.done.raw, doneAt: search.done.at };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const ms = deps.releaseWaitMs ?? Math.max(1_000, deadline - nowMs(deps));
  const pending = new Promise<"pending">((r) => {
    timer = setTimeout(() => r("pending"), ms);
  });
  const waited = await Promise.race([search.promise, pending]).finally(() => clearTimeout(timer));
  return waited === "pending" ? { state: "pending" } : { state: "done", raw: waited, doneAt: finished(search)?.at ?? nowMs(deps) };
}

// ---- series: quick search through Prowlarr + Sonarr's parser ------------------------------------------

/**
 * A release name with the series name but no season or episodes, as private trackers name batches
 * ("Cowboy Bebop (BD 1080p) [Fussoir]", "[Group] Title [BD]"): the same name with the season after the series name,
 * so Sonarr's parser can read it. Only the series name at the start (after [Group] tags) counts; names with a season
 * or episode marker, a movie/special/extra word, or a year other than the series' are left alone. Null otherwise.
 */
export function seasonlessName(title: string, seriesName: string, season: number, year?: number): string | null {
  const nameWords = seriesName.match(/[\p{L}\p{N}]+/gu) ?? [];
  if (!nameWords.length) return null;
  const m = new RegExp(`(?<![\\p{L}\\p{N}])${nameWords.join("[^\\p{L}\\p{N}]+")}(?![\\p{L}\\p{N}])`, "iu").exec(title);
  if (!m || !/^(\s*\[[^\]]*\]\s*)*$/.test(title.slice(0, m.index))) return null;
  const end = m.index + m[0].length;
  const rest = title.slice(end);
  if (NOT_A_SEASONLESS_BATCH.test(rest)) return null;
  // A year in the name names one show (a remake, the live-action): only the series' own.
  if ((rest.match(/\b(?:19|20)\d{2}\b/g) ?? []).some((y) => !year || Number(y) !== year)) return null;
  return `${title.slice(0, end)} ${season2(season)}${rest}`;
}

/**
 * Text queries for one season, most useful first: the series name; name + SNN when there is more than one season (old
 * seasons' packs are past the newest 100 results of the plain name); then the season's own other names and the ones for
 * every season (romaji, "2nd Season"). A "(TV)" or "(2023)" after another name is dropped: it would only narrow the query.
 */
export function seasonQueries(series: Pick<SeriesInfo, "title" | "altTitles" | "seasons">, season: number): string[] {
  const name = words(series.title);
  const several = series.seasons.filter((x) => x.season > 0).length > 1;
  const alts = [...series.altTitles.filter((a) => a.season === season), ...series.altTitles.filter((a) => a.season < 0)].map((a) => words(a.title.replace(/\s*\([^)]*\)/g, " ")));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const q of [name, ...(several ? [`${name} ${season2(season)}`] : []), ...alts]) {
    if (!q || seen.has(q.toLowerCase())) continue;
    seen.add(q.toLowerCase());
    out.push(q);
  }
  return out.slice(0, MAX_QUERIES);
}

/**
 * Each query goes to each Prowlarr indexer separately (a slow indexer costs only its own results). Returns the
 * releases found (most seeded first), the indexers that did not answer at all (missed) and those where only some
 * queries did (partial).
 */
async function indexerResults(deps: Deps, queries: string[], deadline: number): Promise<{ found: TvRelease[]; missed: string[]; partial: string[] }> {
  const indexers = await attempt(deps.prowlarr.torrentIndexers());
  // Without the indexer list, ask all indexers at once.
  const targets: ({ id: number; name: string } | undefined)[] = indexers?.length ? indexers : [undefined];
  const wait = Math.max(3_000, deadline - nowMs(deps) - PARSE_RESERVE_MS);
  const jobs = targets.flatMap((ix) => queries.map((q) => ({ name: ix?.name ?? "Prowlarr", run: deps.prowlarr.searchTv(q, wait, ix?.id) })));
  const settled = await Promise.allSettled(jobs.map((j) => j.run));
  // Nothing answered (Prowlarr down or every indexer too slow): say so, rather than "0 releases found".
  const rejected = settled.filter((x): x is PromiseRejectedResult => x.status === "rejected");
  if (rejected[0] && rejected.length === settled.length) throw rejected[0].reason;

  const tally = new Map<string, { asked: number; failed: number }>();
  jobs.forEach((j, i) => {
    const t = upsert(tally, j.name, () => ({ asked: 0, failed: 0 }));
    t.asked++;
    if (settled[i]?.status === "rejected") t.failed++;
  });
  const seen = new Set<string>();
  const found = settled
    .flatMap((x) => (x.status === "fulfilled" ? x.value : []))
    .filter((r) => {
      const k = `${r.indexerId}|${r.guid}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .sort((a, b) => b.seeders - a.seeders)
    .slice(0, MAX_PARSED);
  return {
    found,
    missed: [...tally].filter(([, t]) => t.failed === t.asked).map(([n]) => n),
    partial: [...tally].filter(([, t]) => t.failed > 0 && t.failed < t.asked).map(([n]) => n),
  };
}

/** What Sonarr's parser made of a release, and the name it was read by when that is not the release's own (a batch named without a season). */
type Read = { parsed: ParsedRelease; readAs?: string };
type SeasonRef = { series: SeriesInfo; season: number; episodesInSeason: number };

/**
 * Runs every candidate through Sonarr's parser until `deadline` (entries past it are missing). Batches named without
 * a season count as the whole season when the series has only one (see seasonlessName).
 */
async function readReleases(deps: Deps, ref: SeasonRef, candidates: TvRelease[], deadline: number): Promise<(Read | undefined)[]> {
  const { series, season } = ref;
  const regular = series.seasons.filter((x) => x.season > 0);
  const guessBatches = regular.length === 1 && regular[0]?.season === season;
  // The same name from several indexers is parsed once.
  const parses = new Map<string, Promise<ParsedRelease | undefined>>();
  const parse = (t: string) => upsert(parses, t, () => attempt(deps.sonarr.parse(t)));
  const readOne = async (c: TvRelease): Promise<Read | undefined> => {
    const p = await parse(c.title);
    const own = p && { parsed: p };
    if (p?.seriesId || !guessBatches || c.size < MIN_BATCH_BYTES_PER_EPISODE * ref.episodesInSeason) return own;
    const alt = seasonlessName(c.title, words(series.title), season, series.year);
    const q = alt ? await parse(alt) : undefined;
    return alt && q?.seriesId === series.id && q.fullSeason ? { parsed: q, readAs: alt } : own;
  };
  const out: (Read | undefined)[] = [];
  for (let i = 0; i < candidates.length && nowMs(deps) < deadline; i += 20) out.push(...(await Promise.all(candidates.slice(i, i + 20).map(readOne))));
  return out;
}

/** One release shaped like Sonarr's interactive search, with its ranking keys; null when it is not this season of this series. */
function toRelease(c: TvRelease, read: Read, ref: SeasonRef, rules: ProfileRules | undefined): { release: RawRelease; rank: number[] } | null {
  const { series, season, episodesInSeason } = ref;
  const p = read.parsed;
  const eps = p.episodes.filter((e) => e.season === season).map((e) => e.episode);
  if (p.seriesId !== series.id || !eps.length) return null;
  // A batch numbered by episode ("01-50", as anime batches are) that covers the whole season is a season pack too.
  const fullSeason = p.fullSeason || (episodesInSeason > 0 && new Set(eps).size >= episodesInSeason);
  // The parser can't see indexer flags (freeleech): add what flag-only custom formats score for this release.
  const flag = rules ? flagScore(c.indexerFlags, rules) : { score: 0, names: [] };
  const scored = flag.score ? { ...p, score: p.score + flag.score, customFormats: [...p.customFormats, ...flag.names] } : p;
  // The verdict is an estimate (allowed quality + minimum score); Sonarr decides for real when the release is pushed.
  const rejections = rules ? profileFit(scored, rules, { size: c.size, seeders: c.seeders, indexer: c.indexer, episodes: eps.length, runtime: series.runtime }) : [];
  const release: RawRelease = {
    guid: c.guid, indexerId: c.indexerId, title: c.title, size: c.size, seeders: c.seeders, leechers: c.leechers, age: c.ageDays ?? undefined, indexer: c.indexer,
    releaseGroup: p.group, quality: { quality: { name: p.quality } }, languages: p.languages.map((name) => ({ name })), customFormats: scored.customFormats.map((name) => ({ name })),
    customFormatScore: scored.score, fullSeason, seasonNumber: season, episodeNumbers: fullSeason ? [] : eps,
    approved: !rejections.length, rejected: rejections.length > 0, rejections, resolution: p.resolution,
    ...(read.readAs ? { note: "No season in the name: read as the whole season." } : {}),
    // Pushed to Sonarr under the name it was read by, so it tracks and imports it.
    push: { title: read.readAs ?? c.title, magnetUrl: c.magnetUrl, downloadUrl: c.downloadUrl, publishDate: c.publishDate, size: c.size, seeders: c.seeders, indexer: c.indexer, seriesId: series.id, indexerFlags: c.indexerFlags },
  };
  // Like Sonarr for a season search: season packs first, then custom format score, resolution, seeders.
  return { release, rank: [Number(fullSeason), scored.score, p.resolution, c.seeders] };
}

/** The release search for one season, answered by `deadline`, in ranking order. */
async function seasonSearch(deps: Deps, series: SeriesInfo, season: number, deadline: number): Promise<{ list: RawRelease[]; missed: string[]; partial: string[] }> {
  const [results, rules] = await Promise.all([
    indexerResults(deps, seasonQueries(series, season), deadline),
    series.qualityProfileId ? attempt(deps.sonarr.profileRules(series.qualityProfileId)) : undefined,
  ]);
  const ref = { series, season, episodesInSeason: series.seasons.find((x) => x.season === season && x.season > 0)?.total ?? 0 };
  const reads = await readReleases(deps, ref, results.found, deadline);
  const ranked = results.found.flatMap((c, i) => {
    const read = reads[i];
    const r = read ? toRelease(c, read, ref, rules) : null;
    return r ? [r] : [];
  });
  ranked.sort((a, b) => b.rank.map((v, i) => v - (a.rank[i] ?? 0)).find((d) => d !== 0) ?? 0);
  return { list: ranked.map((r) => r.release), missed: results.missed, partial: results.partial };
}

/** Season to search when none is given: the first with aired episodes missing, else the latest monitored one. */
async function defaultSeason(deps: Deps, series: SeriesInfo): Promise<number | null> {
  const first = (await deps.sonarr.missingEpisodes(series.id, now(deps))).aired[0];
  if (first) return first.season;
  const monitored = series.seasons.filter((x) => x.monitored && x.season > 0).map((x) => x.season);
  return monitored.length ? Math.max(...monitored) : null;
}

// ---- list_releases --------------------------------------------------------------------------------

type ListArgs = { tmdbId?: number | undefined; type?: MediaType | undefined; query?: string | undefined; season?: number | undefined; includeRejected?: boolean | undefined; limit?: number | undefined };
type Title = Extract<Picked, { kind: "picked" }>;
type Searched = { ok: true; found: Found; season: number | null; missed: string[]; partial: string[] } | { ok: false; outcome: Outcome };
const notAdded = (t: Title, arr: string): Searched => ({ ok: false, outcome: refuse(`not_in_${arr.toLowerCase()}`, `${label(t.details)} is not in ${arr} yet. Use request_media with pickRelease=true to add it without downloading.`) });

async function searchSeries(deps: Deps, t: Title, wanted: number | undefined, deadline: number): Promise<Searched> {
  const series = await deps.sonarr.seriesByTmdb(t.tmdbId);
  if (!series) return notAdded(t, "Sonarr");
  const season = wanted ?? (await defaultSeason(deps, series));
  if (season === null) return { ok: false, outcome: refuse("no_season", `No season of ${label(t.details)} is monitored or missing; pass season.`) };
  if (!series.seasons.some((x) => x.season === season)) return { ok: false, outcome: refuse("bad_season", `${label(t.details)} has no season ${season} in Sonarr.`) };
  const q = await seasonSearch(deps, series, season, deadline);
  return { ok: true, found: { state: "done", raw: q.list, doneAt: nowMs(deps) }, season, missed: q.missed, partial: q.partial };
}

async function searchMovie(deps: Deps, t: Title, deadline: number): Promise<Searched> {
  const movie = await deps.radarr.movieByTmdb(t.tmdbId);
  if (!movie) return notAdded(t, "Radarr");
  return { ok: true, found: await movieSearch(deps, t.tmdbId, movie.id, deadline), season: null, missed: [], partial: [] };
}

async function listReleases(deps: Deps, args: ListArgs): Promise<Outcome> {
  const deadline = nowMs(deps) + SEARCH_BUDGET_MS;
  const t = await pickTitle(deps, args);
  if (t.kind === "outcome") return t.outcome;
  const r = t.type === "tv" ? await searchSeries(deps, t, args.season, deadline) : await searchMovie(deps, t, deadline);
  if (!r.ok) return r.outcome;
  const { found, season, missed, partial } = r;
  const id = { tmdbId: t.tmdbId, type: t.type, title: t.details.title, season };
  const name = `${label(t.details)}${season === null ? "" : ` season ${season}`}`;
  if (found.state === "pending") {
    return { summary: `Radarr is still searching the indexers for ${name}. The search keeps running: call list_releases again with the same arguments shortly.`, data: { ...id, pending: true } };
  }
  const { options, keys } = releaseOptions(found.raw, { includeRejected: args.includeRejected, limit: args.limit ?? 10 });
  // Expiry counts from when the search finished: that is when Sonarr/Radarr cached the results.
  shownFor(deps).set(releaseKey(t.type, t.tmdbId), { at: found.doneAt, season, keys });
  const total = found.raw.length;
  const accepted = found.raw.filter(isApproved).length;
  let tail = "";
  if (options.length) tail = ` Showing ${options.length}${args.includeRejected ? "" : " accepted"}, best first. Grab one with grab_release and its n.`;
  else if (accepted === 0 && total) tail = " None fits the profile; pass includeRejected=true to see them anyway.";
  const gaps = searchGaps(missed, partial);
  return {
    // Series verdicts are an estimate; Radarr's are its own.
    summary: `${name}: ${total} release(s) found, ${accepted} ${t.type === "tv" ? "look like they fit" : "accepted by"} the quality profile.${gaps.text}${tail}`,
    data: { ...id, total, accepted, ...gaps.data, releases: options },
  };
}

/** What to say, and report, about indexers that did not answer in time. */
function searchGaps(missed: string[], partial: string[]): { text: string; data: Record<string, unknown> } {
  if (!missed.length && !partial.length) return { text: "", data: {} };
  const text = (missed.length ? ` No answer in time from ${missed.join(", ")}.` : "") + (partial.length ? ` Some searches on ${partial.join(", ")} ran out of time.` : "") + " The list may be incomplete.";
  return { text, data: { incomplete: true, ...(missed.length ? { missed } : {}), ...(partial.length ? { partial } : {}) } };
}

// ---- grab_release ---------------------------------------------------------------------------------

/** Series: Sonarr checks the release against the profile and only grabs it if it fits. Null when it was sent. */
async function pushToSonarr(deps: Deps, k: Extract<ReleaseKey, { via: "push" }>): Promise<Outcome | null> {
  const r = await deps.sonarr.push(k.push);
  if (!r.approved) {
    return refuse("sonarr_rejected", `Sonarr did not take "${k.title}": ${r.rejections.join("; ") || "rejected by the profile"}. Pick another one; forcing it is only possible in Sonarr's own interactive search.`, { release: k.title, rejections: r.rejections });
  }
  if (r.sent) return null;
  return {
    summary: `Sonarr accepted "${k.title}" but could not send it to qBittorrent, so nothing is downloading (Sonarr's log has the reason). Pick another one, or try again in a moment.`,
    data: { error: "not_sent", release: k.title },
    status: "error",
  };
}

/** Movies: grab from Radarr's search cache. Null when it was sent. */
async function grabFromRadarr(deps: Deps, k: ReleaseKey, key: string): Promise<Outcome | null> {
  try {
    await deps.radarr.grab(k.guid, k.indexerId);
    return null;
  } catch (e) {
    // Radarr answers 404 when the search result has dropped out of its cache.
    if (!(e instanceof HttpError && e.status === 404)) throw e;
    forgetReleases(deps, key);
    return refuse("expired", "That release is no longer in the search cache. Call list_releases again.");
  }
}

async function grabRelease(deps: Deps, args: { tmdbId: number; type: MediaType; n: number; allowRejected?: boolean | undefined }): Promise<Outcome> {
  const key = releaseKey(args.type, args.tmdbId);
  const shown = shownFor(deps).get(key);
  if (!shown || nowMs(deps) - shown.at > RELEASE_LIST_TTL_MS) return refuse("no_list", "No recent release list for this title. Call list_releases first.");
  const k = shown.keys[args.n - 1];
  if (!k) return refuse("bad_n", `The last list has ${shown.keys.length} release(s); there is no number ${args.n}.`);
  if (k.via === "cache" && !k.approved && !args.allowRejected) {
    return refuse("rejected", `"${k.title}" is rejected by the quality profile. Confirm with the user, then call again with allowRejected=true.`, { release: k.title });
  }
  const over = overLimit(deps, `, or grab it in ${args.type === "tv" ? "Sonarr" : "Radarr"} directly`);
  if (over) return over;
  const failed = k.via === "push" ? await pushToSonarr(deps, k) : await grabFromRadarr(deps, k, key);
  if (failed) return failed;
  forgetReleases(deps, key);
  return { summary: `Sent "${k.title}" to qBittorrent. get_queue shows its progress.`, data: { release: k.title, season: shown.season, usedToday: todaysRequests(deps) + 1, dailyLimit: deps.dailyRequestLimit } };
}

// ---- registration ---------------------------------------------------------------------------------

export function registerReleaseTools(server: McpServer, deps: Deps, exec: Exec): void {
  server.registerTool(
    "list_releases",
    cfg(
      "List releases to choose from",
      "Indexer search (nothing is grabbed) for a title already in Sonarr/Radarr, listing the releases with quality, size (GB), seeders, age (days), indexer, release group, languages, custom formats and score, season pack vs episodes, and whether the quality profile accepts it (and why not). Numbered best first; the user picks one and you call grab_release with that n. For series, one season per call (default: the first season with aired episodes missing). Hidden by default: releases the profile rejects; includeRejected=true shows them too. Titles not in Sonarr/Radarr yet: request_media with pickRelease=true first. " +
        "One search, answered within 20 seconds. Series: the series name, name + season and its other names (romaji, \"2nd Season\") on every indexer, each release read and scored by Sonarr's parser; the verdict applies Sonarr's quality, score, size and seeder rules, and Sonarr makes the final check when the release is grabbed. Movies: Radarr's own search, exact verdicts; in the rare case it is still running after 20 seconds the answer is pending: tell the user and call again with the same arguments shortly." +
        UNTRUSTED,
      {
        tmdbId: z.number().int().positive().optional(),
        type: typeEnum.optional(),
        query: z.string().min(1).max(200).optional(),
        season: z.number().int().min(0).max(100).optional(),
        includeRejected: z.boolean().optional(),
        limit: z.number().int().min(1).max(30).optional(),
      },
      "search",
    ),
    (args) => exec("list_releases", args, () => listReleases(deps, args)),
  );
  server.registerTool(
    "grab_release",
    cfg(
      "Download a chosen release",
      "Send one release from the latest list_releases result for that title to the download client. n is the number shown there; only call after the user picked it. Series: Sonarr checks the release against the quality profile when it is sent and refuses one that does not fit. Movies the profile rejected need allowRejected=true (tell the user first). Lists expire after 25 minutes; then call list_releases again. Counts toward the daily request limit.",
      { tmdbId: z.number().int().positive(), type: typeEnum, n: z.number().int().min(1).max(30), allowRejected: z.boolean().optional() },
      "act",
    ),
    (args) => exec("grab_release", args, () => grabRelease(deps, args)),
  );
}
