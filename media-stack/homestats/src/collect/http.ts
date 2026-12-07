export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/**
 * The one place untyped JSON is given a declared type; an empty body is null. Nothing is validated:
 * `T` must list only the fields that are read, all optional, so callers handle anything missing.
 */
export async function readJson<T>(res: Response): Promise<T | null> {
  const text = await res.text();
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- deliberate trust boundary for third-party JSON
  return text ? (JSON.parse(text) as T) : null;
}

/** GET JSON with a timeout. Errors name the service and status only (never URLs, keys or bodies). */
export async function getJson<T>(service: string, url: string | URL, opts: { headers?: Record<string, string>; fetch?: FetchLike; timeoutMs?: number } = {}): Promise<T | null> {
  let res: Response;
  try {
    res = await (opts.fetch ?? fetch)(url, {
      method: "GET",
      headers: { Accept: "application/json", ...opts.headers },
      signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
    });
  } catch {
    throw new Error(`${service} unreachable`);
  }
  if (!res.ok) throw new Error(`${service} returned HTTP ${res.status}`);
  return readJson<T>(res);
}

const CONTROL_CHARS = new RegExp("[\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029]+", "g");

/** Flatten untrusted text (titles, device names) to one short line. */
export function clean(value: string | number | null | undefined, max = 120): string {
  if (value === null || value === undefined) return "";
  const s = String(value)
    .replace(CONTROL_CHARS, " ")
    .replace(/\s+/g, " ")
    .trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}
