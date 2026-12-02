export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** GET/POST JSON with a timeout. Errors name the service and status only (never URLs, keys or bodies). */
export async function getJson<T>(
  service: string,
  url: string | URL,
  opts: { headers?: Record<string, string>; fetch?: FetchLike; timeoutMs?: number; method?: string; body?: unknown } = {},
): Promise<T> {
  let res: Response;
  try {
    res = await (opts.fetch ?? fetch)(url, {
      method: opts.method ?? "GET",
      headers: { Accept: "application/json", ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}), ...opts.headers },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
    });
  } catch {
    throw new Error(`${service} unreachable`);
  }
  if (!res.ok) throw new Error(`${service} returned HTTP ${res.status}`);
  const text = await res.text();
  return (text ? JSON.parse(text) : null) as T;
}

const CONTROL_CHARS = new RegExp("[\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029]+", "g");

/** Flatten untrusted text (titles, device names) to one short line. */
export function clean(value: unknown, max = 120): string {
  if (value === null || value === undefined) return "";
  const s = String(value)
    .replace(CONTROL_CHARS, " ")
    .replace(/\s+/g, " ")
    .trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}
