export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export class HttpError extends Error {
  constructor(
    readonly service: string,
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export interface ClientOptions {
  baseUrl: string;
  apiKey: string;
  fetch?: FetchLike;
  timeoutMs?: number;
}

/** Tiny JSON client. Keys go in headers only; error messages never contain URLs with secrets or response bodies. */
export class JsonClient {
  protected readonly base: string;
  protected readonly doFetch: FetchLike;
  protected readonly timeoutMs: number;

  constructor(
    protected readonly service: string,
    protected readonly opts: ClientOptions,
    private readonly authHeaders: (key: string) => Record<string, string>,
  ) {
    this.base = opts.baseUrl.replace(/\/+$/, "");
    this.doFetch = opts.fetch ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? 10_000;
  }

  protected async request<T>(method: "GET" | "POST" | "PUT" | "DELETE", path: string, query?: Record<string, string | number | undefined>, body?: unknown, timeoutMs?: number): Promise<T> {
    const url = new URL(this.base + path);
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined) url.searchParams.set(k, String(v));
    let res: Response;
    try {
      res = await this.doFetch(url, {
        method,
        headers: {
          Accept: "application/json",
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
          ...this.authHeaders(this.opts.apiKey),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs ?? this.timeoutMs),
      });
    } catch (e) {
      const timeout = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
      throw new HttpError(this.service, 0, timeout ? `${this.service} timed out` : `${this.service} is unreachable`);
    }
    if (!res.ok) throw new HttpError(this.service, res.status, `${this.service} returned HTTP ${res.status}`);
    const text = await res.text();
    return (text ? JSON.parse(text) : null) as T;
  }
}
