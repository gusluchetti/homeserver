/** Environment configuration. Fails fast naming missing variables (never their values). */

export interface Config {
  port: number;
  stateDir: string;
  timezone: string;
  apiToken: string;
  dockerUrl: string;
  composeProject: string;
  dataDir: string;
  /** The file share, mounted read-only; missing means no share section in the report. */
  shareDir: string;
  jellyfin: { url: string; apiKey: string };
  sonarr: { url: string; apiKey: string };
  radarr: { url: string; apiKey: string };
  mail: { apiKey: string; from: string; to: string };
  /** Weekly report: ISO weekday (1 = Monday) and local hour. */
  weekly: { weekday: number; hour: number };
  alerts: { downMinutes: number; diskFreePct: number };
}

const REQUIRED = ["HOMESTATS_TOKEN", "JELLYFIN_URL", "JELLYFIN_API_KEY", "SONARR_URL", "SONARR_API_KEY", "RADARR_URL", "RADARR_API_KEY", "RESEND_API_KEY", "REPORT_FROM", "REPORT_TO"] as const;

const int = (v: string | undefined, def: number, min: number, max: number, name: string): number => {
  const n = Number(v ?? def);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} must be an integer between ${min} and ${max}`);
  return n;
};

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const missing = REQUIRED.filter((k) => !env[k]?.trim());
  if (missing.length) throw new Error(`Missing required environment variables: ${missing.join(", ")}`);
  const get = (k: (typeof REQUIRED)[number]) => env[k]!.trim();
  if (get("HOMESTATS_TOKEN").length < 32) throw new Error("HOMESTATS_TOKEN must be at least 32 characters");
  return {
    port: int(env.PORT, 8790, 1, 65535, "PORT"),
    stateDir: env.STATE_DIR ?? "/state",
    timezone: env.TZ ?? "UTC",
    apiToken: get("HOMESTATS_TOKEN"),
    dockerUrl: env.DOCKER_URL ?? "http://socket-proxy:2375",
    composeProject: env.COMPOSE_PROJECT ?? "media",
    dataDir: env.DATA_DIR ?? "/data",
    shareDir: env.SHARE_DIR ?? "/share",
    jellyfin: { url: get("JELLYFIN_URL"), apiKey: get("JELLYFIN_API_KEY") },
    sonarr: { url: get("SONARR_URL"), apiKey: get("SONARR_API_KEY") },
    radarr: { url: get("RADARR_URL"), apiKey: get("RADARR_API_KEY") },
    mail: { apiKey: get("RESEND_API_KEY"), from: get("REPORT_FROM"), to: get("REPORT_TO") },
    weekly: { weekday: int(env.REPORT_WEEKDAY, 1, 1, 7, "REPORT_WEEKDAY"), hour: int(env.REPORT_HOUR, 8, 0, 23, "REPORT_HOUR") },
    alerts: {
      downMinutes: int(env.ALERT_DOWN_MINUTES, 10, 1, 1440, "ALERT_DOWN_MINUTES"),
      diskFreePct: int(env.ALERT_DISK_FREE_PCT, 10, 1, 50, "ALERT_DISK_FREE_PCT"),
    },
  };
}
