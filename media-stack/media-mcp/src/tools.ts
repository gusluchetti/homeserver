/**
 * MCP tools. Movies and series are found through Radarr and Sonarr's own lookup and added to them directly
 * (anime routed by profile and tag name); music goes to Lidarr. Writes are limited to: adding a title to
 * Sonarr/Radarr (searching right away, or not with pickRelease), grabbing a release that list_releases showed,
 * `retry_search` (search command only), and `mark_watched` (Jellyfin play state of one user). Daily limit shared
 * by request_media, request_album and grab_release. Server stats come read-only from homestats.
 * Out of scope on purpose: deleting anything, changing settings, raw API passthrough, shell/Docker access.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { runner, type Deps } from "./tools/core.js";
import { registerLibraryTools } from "./tools/library.js";
import { registerMediaTools } from "./tools/media.js";
import { registerReleaseTools } from "./tools/releases.js";

export type { Deps } from "./tools/core.js";
export { RETRY_COOLDOWN_SEC } from "./tools/media.js";
export { MAX_PARSED, RELEASE_LIST_TTL_MS, SEARCH_BUDGET_MS, seasonlessName, seasonQueries } from "./tools/releases.js";

export function registerTools(server: McpServer, deps: Deps, clientId?: string): void {
  const exec = runner(deps, clientId);
  registerMediaTools(server, deps, exec);
  registerReleaseTools(server, deps, exec);
  registerLibraryTools(server, deps, exec);
}
