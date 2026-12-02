/**
 * Titles and overviews come from TMDB / Jellyfin / release names: untrusted text.
 * Flatten to a single line, drop control characters, truncate. Never interpret.
 */
const CONTROL_CHARS = new RegExp("[\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029]+", "g");

export function clean(value: unknown, max = 200): string {
  if (value === null || value === undefined) return "";
  const s = String(value).replace(CONTROL_CHARS, " ").replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, Math.max(0, max - 1))}\u2026` : s;
}

export const year = (date: unknown): number | null => {
  const m = /^(\d{4})/.exec(String(date ?? ""));
  return m ? Number(m[1]) : null;
};
