/**
 * Titles and overviews come from TMDB / Jellyfin / release names: untrusted text.
 * Flatten to a single line, drop control characters, truncate. Never interpret.
 */
const CONTROL_CHARS = new RegExp("[\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029]+", "g");

/** JSON scalars only: objects would stringify as "[object Object]". */
export type Scalar = string | number | boolean | null | undefined;

/** A JSON number or string the code converts with Number()/String() before use instead of trusting which it is. */
export type Coerced = string | number;

export function clean(value: Scalar, max = 200): string {
  if (value === null || value === undefined) return "";
  const s = String(value).replace(CONTROL_CHARS, " ").replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, Math.max(0, max - 1))}\u2026` : s;
}

export const year = (date: string | null | undefined): number | null => {
  const m = /^(\d{4})/.exec(date ?? "");
  return m ? Number(m[1]) : null;
};

/** A title reduced to its letters and digits (lower case, accents split off), for comparing names; `sep` replaces everything else. */
export const foldTitle = (t: string, sep = ""): string => t.toLowerCase().normalize("NFKD").replace(/[^\p{L}\p{N}]+/gu, sep).trim();
