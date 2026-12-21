/** Environment configuration. Fails fast naming missing variables (never their values). */

export interface Config {
  port: number;
  stateDir: string;
  timezone: string;
  apiToken: string;
  dockerUrl: string;
  composeProject: string;
  dataDir: string;
  jellyfin: { url: string; apiKey: string };
  sonarr: { url: string; apiKey: string };
  radarr: { url: string; apiKey: string };
  /** Free share below which a "disk almost full" / "memory almost full" incident is recorded. */
  incidents: { diskFreePct: number; memFreePct: number };
}

const REQUIRED = ["HOMESTATS_TOKEN", "JELLYFIN_URL", "JELLYFIN_API_KEY", "SONARR_URL", "SONARR_API_KEY", "RADARR_URL", "RADARR_API_KEY"] as const;

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const get = (k: (typeof REQUIRED)[number]) => env[k]?.trim() ?? "";
  const missing = REQUIRED.filter((k) => !get(k));
  if (missing.length) throw new Error(`Missing required environment variables: ${missing.join(", ")}`);
  const int = (name: string, def: number, min: number, max: number): number => {
    const n = Number(env[name] ?? def);
    if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} must be an integer between ${min} and ${max}`);
    return n;
  };
  if (get("HOMESTATS_TOKEN").length < 32) throw new Error("HOMESTATS_TOKEN must be at least 32 characters");
  return {
    port: int("PORT", 8790, 1, 65535),
    stateDir: env.STATE_DIR ?? "/state",
    timezone: env.TZ ?? "UTC",
    apiToken: get("HOMESTATS_TOKEN"),
    dockerUrl: env.DOCKER_URL ?? "http://socket-proxy:2375",
    composeProject: env.COMPOSE_PROJECT ?? "media",
    dataDir: env.DATA_DIR ?? "/data",
    jellyfin: { url: get("JELLYFIN_URL"), apiKey: get("JELLYFIN_API_KEY") },
    sonarr: { url: get("SONARR_URL"), apiKey: get("SONARR_API_KEY") },
    radarr: { url: get("RADARR_URL"), apiKey: get("RADARR_API_KEY") },
    incidents: {
      diskFreePct: int("INCIDENT_DISK_FREE_PCT", 10, 1, 50),
      memFreePct: int("INCIDENT_MEM_FREE_PCT", 10, 1, 50),
    },
  };
}
