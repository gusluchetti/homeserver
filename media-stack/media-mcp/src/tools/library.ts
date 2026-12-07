/** What is in Jellyfin and what to watch, music requests (Lidarr), and server stats (homestats). */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { HomestatsNow } from "../clients/homestats.js";
import type { WatchTarget } from "../clients/jellyfin.js";
import { cfg, label, overLimit, refuse, s, todaysRequests, UNTRUSTED, type Deps, type Exec, type Outcome } from "./core.js";

// ---- Jellyfin library -----------------------------------------------------------------------------

const NOUN = { movies: "movies", tv: "series", music: "albums" } as const;
const norm = (t: string) => t.toLowerCase().normalize("NFKD").replace(/[^\p{L}\p{N}]+/gu, "");

async function listLibrary(deps: Deps, args: { kind: keyof typeof NOUN; filter?: string | undefined; limit?: number | undefined; offset?: number | undefined }): Promise<Outcome> {
  const all = await deps.jellyfin.library(args.kind);
  const f = args.filter ? norm(args.filter) : "";
  const matching = f ? all.filter((r) => norm("title" in r ? r.title : `${r.artist} ${r.album}`).includes(f)) : all;
  const offset = args.offset ?? 0;
  const rows = matching.slice(offset, offset + (args.limit ?? 200));
  const end = offset + rows.length;
  let page = "";
  if (!rows.length && matching.length) page = ` Offset ${offset} is past the end.`;
  else if (rows.length < matching.length) page = ` Showing ${offset + 1}-${end}${end < matching.length ? `; pass offset ${end} for more` : ""}.`;
  return {
    summary: `${args.kind}: ${matching.length} ${NOUN[args.kind]}${f ? ` matching "${(args.filter ?? "").slice(0, 40)}"` : ""}.${page}`,
    data: { kind: args.kind, total: matching.length, offset, shown: rows.length, rows },
  };
}

async function recentlyAdded(deps: Deps, args: { limit?: number | undefined }): Promise<Outcome> {
  const items = await deps.jellyfin.recentlyAdded(args.limit ?? 10);
  return { summary: items.length ? `${items.length} recent addition${s(items.length)}.` : "Nothing has been added recently.", data: { items } };
}

async function nowPlaying(deps: Deps): Promise<Outcome> {
  const sessions = await deps.jellyfin.nowPlaying();
  return { summary: sessions.length ? `${sessions.length} active playback session${s(sessions.length)}.` : "Nobody is watching right now.", data: { sessions } };
}

async function nextUp(deps: Deps, args: { limit?: number | undefined }): Promise<Outcome> {
  const items = await deps.jellyfin.upNext(args.limit ?? 10);
  const resume = items.filter((i) => i.kind === "resume").length;
  const next = items.length - resume;
  return { summary: items.length ? `${resume} in progress, ${next} next episode${s(next)} up.` : "Nothing in progress and no next episodes.", data: { items } };
}

// ---- mark_watched ---------------------------------------------------------------------------------

type WatchArgs = { title: string; year?: number | undefined; season?: number | undefined; episode?: number | undefined; through?: boolean | undefined; watched?: boolean | undefined };

/** The one library title the arguments mean, or the refusal (not found, or several to choose from). */
async function watchTarget(deps: Deps, args: WatchArgs): Promise<WatchTarget | Outcome> {
  const { year } = args;
  const found = await deps.jellyfin.findTitle(args.title);
  const matches = year ? found.filter((m) => m.year === null || Math.abs(m.year - year) <= 1) : found;
  const [first, ...rest] = matches;
  const q = args.title.slice(0, 60);
  if (!first) return refuse("not_found", `"${q}" is not in the Jellyfin library.`);
  if (rest.length) return { summary: `Several titles match "${q}". Which one?`, data: { candidates: matches.map(({ id: _id, ...m }) => m) }, status: "refused" };
  return first;
}

function episodeScope(args: WatchArgs): string {
  if (args.season === undefined) return "all episodes";
  if (args.episode === undefined) return `season ${args.season}`;
  return args.through ? `everything up to S${args.season}E${args.episode}` : `S${args.season}E${args.episode}`;
}

async function markWatched(deps: Deps, args: WatchArgs): Promise<Outcome> {
  const watched = args.watched ?? true;
  if (args.episode !== undefined && args.season === undefined) return refuse("missing_season", "Give the season together with the episode.");
  const t = await watchTarget(deps, args);
  if ("summary" in t) return t;
  const name = label(t);
  const verb = watched ? "watched" : "unwatched";
  if (t.type === "Movie") {
    if (args.season !== undefined) return refuse("not_series", `${name} is a movie; seasons do not apply.`);
    await deps.jellyfin.setPlayed(t.id, watched);
    return { summary: `Marked ${name} as ${verb}.`, data: { title: t.title, type: "movie", watched, changed: 1 } };
  }
  const eps = await deps.jellyfin.episodes(t.id, { season: args.season, episode: args.episode, through: args.through });
  if (!eps.length) return refuse("no_episodes", `No matching episodes of ${name} are in the library.`);
  const todo = eps.filter((e) => e.played !== watched);
  for (const e of todo) await deps.jellyfin.setPlayed(e.id, watched);
  const scope = episodeScope(args);
  const unchanged = eps.length - todo.length;
  return {
    summary: `Marked ${scope} of ${name} as ${verb} (${todo.length} changed, ${unchanged} already ${verb}).`,
    data: { title: t.title, type: "series", watched, scope, changed: todo.length, unchanged, first: eps[0]?.code, last: eps.at(-1)?.code },
  };
}

// ---- music (Lidarr) -------------------------------------------------------------------------------

async function searchMusic(deps: Deps, args: { query: string }): Promise<Outcome> {
  const results = await deps.lidarr.searchAlbums(args.query);
  const have = results.filter((r) => r.inLibrary).length;
  const q = args.query.slice(0, 60);
  return {
    summary: results.length ? `${results.length} album candidate${s(results.length)} for "${q}"${have ? `; ${have} already in the library` : ""}.` : `No albums found for "${q}".`,
    data: { results },
  };
}

async function requestAlbum(deps: Deps, args: { albumId: string }): Promise<Outcome> {
  const over = overLimit(deps);
  if (over) return over;
  const r = await deps.lidarr.requestAlbum(args.albumId);
  if (!r) return refuse("not_found", `No album with id ${args.albumId} was found. Use search_music first.`);
  const name = `${r.artist} - ${r.title}`;
  if (r.action === "already_downloaded") return { summary: `${name} is already in the library. Nothing to do.`, data: { ...r }, status: "refused" };
  let renamed = "";
  if (r.formerName) {
    renamed = r.pushedRelease
      ? ` ${r.artist} was formerly ${r.formerName}; found and sent "${r.pushedRelease}".`
      : ` ${r.artist} was formerly ${r.formerName}; no FLAC/320 release found under that name either, Lidarr keeps looking.`;
  }
  return { summary: `Requested ${name}; Lidarr is searching for it now.${renamed}`, data: { ...r, usedToday: todaysRequests(deps) + 1, dailyLimit: deps.dailyRequestLimit } };
}

// ---- server (homestats) ---------------------------------------------------------------------------

function servicesLine(stats: HomestatsNow): string {
  if (stats.containersStale) return "Service states unknown (Docker not answering).";
  const down = (stats.containers ?? []).filter((c) => !c.up).map((c) => c.name);
  return down.length ? `Down: ${down.join(", ")}.` : "All services up.";
}

async function serverStats(deps: Deps, args: { date?: string | undefined; from?: string | undefined; to?: string | undefined }): Promise<Outcome> {
  if (args.date || args.from) {
    const r = await deps.homestats.report(args.date ? { date: args.date } : { from: args.from, to: args.to ?? args.from });
    return { summary: r.text, data: r.report };
  }
  const stats = await deps.homestats.now();
  const h = stats.host ?? {};
  return {
    summary: `${stats.stale ? "Stats are stale (collector not running?). " : ""}CPU ${h.cpuPct ?? "?"}%, RAM ${h.memUsedGb ?? "?"}/${h.memTotalGb ?? "?"} GB, GPU ${h.gpuPct ?? "?"}%, CPU ${h.cpuTempC ?? "?"} °C. ${servicesLine(stats)} ${(stats.streams ?? []).length} active stream(s).`,
    data: { ...stats },
  };
}

async function diskUsage(deps: Deps): Promise<Outcome> {
  const d = await deps.homestats.disk();
  const folders = (d.folders ?? []).map((f) => `${f.name} ${f.gb} GB`).join(", ");
  const full = d.weeksUntilFull ? `, full in ~${d.weeksUntilFull} weeks` : "";
  const growth = d.growthGbPerWeek === null ? "" : ` Growing ${d.growthGbPerWeek} GB/week${full}.`;
  return { summary: `${d.freeGb} GB free of ${d.totalGb} GB (${d.freePct}%).${growth}${folders ? ` Folders: ${folders}.` : ""}`, data: { ...d } };
}

// ---- registration ---------------------------------------------------------------------------------

const DAY = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional();

function registerJellyfinTools(server: McpServer, deps: Deps, exec: Exec): void {
  server.registerTool(
    "recently_added",
    cfg("Recently added to Jellyfin", "Latest additions to the Jellyfin library (episodes are grouped by show)." + UNTRUSTED, { limit: z.number().int().min(1).max(20).optional() }, "read"),
    (args) => exec("recently_added", args, () => recentlyAdded(deps, args)),
  );
  server.registerTool(
    "list_library",
    cfg(
      "List the whole library",
      "Everything playable in Jellyfin for one library: movies (title, year, watched), tv (title, year, episodes on disk per season, unwatched count) or music (artist, album, year, tracks; includes albums Lidarr does not manage). Optional `filter` matches title/artist/album text. Paged: up to `limit` rows (default 200) from `offset`; `total` says how many match. Use for \"what do we have\" questions; use search_media/search_music to find things not yet in the library." +
        UNTRUSTED,
      { kind: z.enum(["movies", "tv", "music"]), filter: z.string().min(1).max(100).optional(), limit: z.number().int().min(1).max(500).optional(), offset: z.number().int().min(0).optional() },
      "read",
    ),
    (args) => exec("list_library", args, () => listLibrary(deps, args)),
  );
  server.registerTool("now_playing", cfg("Who is watching now", "Active Jellyfin playback sessions: who, what, on which device." + UNTRUSTED, {}, "read"), (args) =>
    exec("now_playing", args, () => nowPlaying(deps)),
  );
  server.registerTool(
    "next_up",
    cfg(
      "What to watch next",
      "Continue watching (in-progress movies/episodes with progress) and the next unwatched episode of each show being watched, for the server's Jellyfin user." + UNTRUSTED,
      { limit: z.number().int().min(1).max(30).optional() },
      "read",
    ),
    (args) => exec("next_up", args, () => nextUp(deps, args)),
  );
  server.registerTool(
    "mark_watched",
    cfg(
      "Mark as watched / unwatched",
      "Set Jellyfin play state for a movie or series by title. For series: no season = every regular episode; season only = that season; season + episode = that episode; add through=true to mark everything from S1E1 up to and including that episode (e.g. \"I'm caught up to S2E5\"). watched=false marks unwatched. Only changes play state; never deletes anything. If several titles match, it returns them so the user can choose (pass year to disambiguate).",
      {
        title: z.string().min(1).max(200),
        year: z.number().int().min(1900).max(2100).optional(),
        season: z.number().int().min(0).max(100).optional(),
        episode: z.number().int().min(1).max(5000).optional(),
        through: z.boolean().optional(),
        watched: z.boolean().optional(),
      },
      "write",
    ),
    (args) => exec("mark_watched", args, () => markWatched(deps, args)),
  );
}

export function registerLibraryTools(server: McpServer, deps: Deps, exec: Exec): void {
  registerJellyfinTools(server, deps, exec);
  server.registerTool(
    "search_music",
    cfg(
      "Search music albums",
      "Search albums (MusicBrainz, through Lidarr) by artist and/or album name, e.g. \"Daft Punk Discovery\". Returns up to 8 candidates with albumId, artist, year, type (Album/EP/Single, plus secondary types like Live, Compilation, Soundtrack, Remix) and library state. Use before request_album." +
        UNTRUSTED,
      { query: z.string().min(1).max(200) },
      "read",
    ),
    (args) => exec("search_music", args, () => searchMusic(deps, args)),
  );
  server.registerTool(
    "request_album",
    cfg(
      "Request a music album",
      "Add one album to Lidarr and search for it (FLAC preferred, MP3/AAC 320 fallback); it then shows up in Jellyfin's Music library. Only that album is downloaded, not the artist's discography. Counts toward the same daily request limit as request_media. Only call after search_music identified the right album; ask the user when several are plausible (remaster vs original, deluxe editions, live albums).",
      { albumId: z.string().uuid() },
      "write",
    ),
    (args) => exec("request_album", args, () => requestAlbum(deps, args)),
  );
  server.registerTool(
    "server_stats",
    cfg(
      "Server health and performance",
      "Home server stats from homestats. With no dates: right now (CPU, RAM, GPU, temperatures, each service up/down and health, open incidents, active streams). With date (YYYY-MM-DD) or from/to: a report for those local days: uptime %, incidents, CPU/RAM/GPU averages and peaks, busiest hour, per-service uptime and resources, hours watched, top titles, library additions, requests, downloaded GB, plus the change vs the previous period of the same length. Resolve relative days (\"yesterday\", \"last week\") to dates yourself; the server time zone is America/Sao_Paulo. Data is kept for 400 days (hourly detail).",
      { date: DAY, from: DAY, to: DAY },
      "read",
    ),
    (args) => exec("server_stats", args, () => serverStats(deps, args)),
  );
  server.registerTool(
    "disk_usage",
    cfg(
      "Disk space",
      "Free space on the media disk, size of movies / tv / music / torrents, space used only by seeding torrents (not hardlinked into the library), growth per week and an estimate of when the disk is full.",
      {},
      "read",
    ),
    (args) => exec("disk_usage", args, () => diskUsage(deps)),
  );
}
