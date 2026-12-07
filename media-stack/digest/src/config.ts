/** Environment configuration. Fails fast naming missing variables (never their values). */

export interface Section {
  /** Miniflux category title, matched case-insensitively. */
  title: string;
  limit: number;
  /** Show each entry's first image (comics). */
  images: boolean;
}

export interface Config {
  stateDir: string;
  timezone: string;
  miniflux: { url: string; apiKey: string; publicUrl: string };
  mail: { apiKey: string; from: string; to: string };
  /** ISO weekdays (1 = Monday) and local hour to send on. */
  days: number[];
  hour: number;
  /** Empty: every category, alphabetically, with the default limit. */
  sections: Section[];
}

export const DEFAULT_LIMIT = 8;

const REQUIRED = ["MINIFLUX_URL", "MINIFLUX_API_KEY", "RESEND_API_KEY", "DIGEST_FROM", "DIGEST_TO"] as const;

/**
 * "CS2:6, PC gaming, xkcd:3:images" -> sections in that order.
 * Each part is a category title, then an optional item limit, then the optional word "images".
 */
export function parseSections(spec: string | undefined): Section[] {
  if (!spec?.trim()) return [];
  return spec.split(",").map((raw) => {
    const parts = raw.split(":").map((p) => p.trim());
    const title = parts[0] ?? "";
    if (!title) throw new Error(`DIGEST_SECTIONS: empty section name in "${spec}"`);
    let limit = DEFAULT_LIMIT;
    let images = false;
    for (const opt of parts.slice(1)) {
      if (opt.toLowerCase() === "images") images = true;
      else if (/^\d+$/.test(opt) && +opt >= 1 && +opt <= 50) limit = +opt;
      else throw new Error(`DIGEST_SECTIONS: "${opt}" in "${raw.trim()}" is not a limit (1-50) or "images"`);
    }
    return { title, limit, images };
  });
}

export function parseDays(spec: string | undefined): number[] {
  const days = (spec?.trim() || "2,4").split(",").map((d) => Number(d.trim()));
  if (!days.length || days.some((d) => !Number.isInteger(d) || d < 1 || d > 7)) {
    throw new Error("DIGEST_DAYS must be ISO weekdays 1-7 separated by commas, e.g. 2,4");
  }
  return [...new Set(days)].sort((a, b) => a - b);
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const missing = REQUIRED.filter((k) => !env[k]?.trim());
  if (missing.length) throw new Error(`Missing required environment variables: ${missing.join(", ")}`);
  const get = (k: (typeof REQUIRED)[number]) => (env[k] ?? "").trim();
  const hour = Number(env.DIGEST_HOUR?.trim() || 8);
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) throw new Error("DIGEST_HOUR must be an hour 0-23");
  const url = get("MINIFLUX_URL").replace(/\/+$/, "");
  return {
    stateDir: env.STATE_DIR ?? "/state",
    timezone: env.TZ || "UTC",
    miniflux: { url, apiKey: get("MINIFLUX_API_KEY"), publicUrl: (env.MINIFLUX_PUBLIC_URL?.trim() || url).replace(/\/+$/, "") },
    mail: { apiKey: get("RESEND_API_KEY"), from: get("DIGEST_FROM"), to: get("DIGEST_TO") },
    days: parseDays(env.DIGEST_DAYS),
    hour,
    sections: parseSections(env.DIGEST_SECTIONS),
  };
}
