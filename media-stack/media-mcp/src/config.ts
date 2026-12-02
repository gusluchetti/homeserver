/** Environment configuration. Fails fast naming missing variables (never their values). */

export interface ServiceConfig {
  url: string;
  apiKey: string;
}

export interface Config {
  port: number;
  publicBaseUrl: URL;
  stateDir: string;
  timezone: string;
  seerr: ServiceConfig;
  sonarr: ServiceConfig;
  radarr: ServiceConfig;
  jellyfin: ServiceConfig;
  lidarr: ServiceConfig;
  prowlarr: ServiceConfig;
  homestats: ServiceConfig;
  /** Jellyfin user for next_up / mark_watched (default: first administrator). */
  jellyfinUser?: string;
  passphraseHash: string;
  dailyRequestLimit: number;
}

const REQUIRED = [
  "PUBLIC_BASE_URL",
  "SEERR_URL",
  "SEERR_API_KEY",
  "SONARR_URL",
  "SONARR_API_KEY",
  "RADARR_URL",
  "RADARR_API_KEY",
  "JELLYFIN_URL",
  "JELLYFIN_API_KEY",
  "LIDARR_URL",
  "LIDARR_API_KEY",
  "PROWLARR_URL",
  "PROWLARR_API_KEY",
  "HOMESTATS_URL",
  "HOMESTATS_TOKEN",
  "MCP_PASSPHRASE_HASH",
] as const;

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const missing = REQUIRED.filter((k) => !env[k]?.trim());
  if (missing.length) throw new Error(`Missing required environment variables: ${missing.join(", ")}`);
  const get = (k: (typeof REQUIRED)[number]) => env[k]!.trim();

  const publicBaseUrl = new URL(get("PUBLIC_BASE_URL"));
  const isLocal = ["localhost", "127.0.0.1"].includes(publicBaseUrl.hostname);
  if (publicBaseUrl.protocol !== "https:" && !isLocal) throw new Error("PUBLIC_BASE_URL must be https");

  const limit = Number(env.MCP_DAILY_REQUEST_LIMIT ?? "10");
  if (!Number.isInteger(limit) || limit < 0) throw new Error("MCP_DAILY_REQUEST_LIMIT must be a non-negative integer");

  return {
    port: Number(env.PORT ?? "8787"),
    publicBaseUrl: new URL(publicBaseUrl.origin),
    stateDir: env.STATE_DIR ?? "/state",
    timezone: env.TZ ?? "UTC",
    seerr: { url: get("SEERR_URL"), apiKey: get("SEERR_API_KEY") },
    sonarr: { url: get("SONARR_URL"), apiKey: get("SONARR_API_KEY") },
    radarr: { url: get("RADARR_URL"), apiKey: get("RADARR_API_KEY") },
    jellyfin: { url: get("JELLYFIN_URL"), apiKey: get("JELLYFIN_API_KEY") },
    lidarr: { url: get("LIDARR_URL"), apiKey: get("LIDARR_API_KEY") },
    prowlarr: { url: get("PROWLARR_URL"), apiKey: get("PROWLARR_API_KEY") },
    homestats: { url: get("HOMESTATS_URL"), apiKey: get("HOMESTATS_TOKEN") },
    jellyfinUser: env.JELLYFIN_USER?.trim() || undefined,
    passphraseHash: get("MCP_PASSPHRASE_HASH"),
    dailyRequestLimit: limit,
  };
}
