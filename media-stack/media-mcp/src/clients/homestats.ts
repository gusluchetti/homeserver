import { JsonClient, type ClientOptions } from "./http.js";

// Type aliases, not interfaces: tool results carry these as `Record<string, unknown>` data.
/** Current samples: the fields the tools read; everything is passed on as data. */
export type HomestatsNow = {
  stale?: boolean;
  /** The container list is older than the host sample (Docker was unreachable). */
  containersStale?: boolean;
  host?: { cpuPct?: number | null; memUsedGb?: number | null; memTotalGb?: number | null; gpuPct?: number | null; cpuTempC?: number | null } | null;
  containers?: { name: string; up?: boolean }[] | null;
  streams?: unknown[] | null;
};

export type HomestatsDisk = {
  freeGb: number | null;
  totalGb: number | null;
  freePct: number | null;
  growthGbPerWeek: number | null;
  weeksUntilFull: number | null;
  folders?: { name: string; gb: number | null }[] | null;
};

export interface HomestatsReport {
  report: Record<string, unknown>;
  text: string;
}

/** Read-only client for the internal homestats API (media network, bearer token). Responses are our own data. */
export class HomestatsClient extends JsonClient {
  constructor(opts: ClientOptions) {
    super("homestats", opts, (key) => ({ Authorization: `Bearer ${key}` }));
  }

  report(range: { date?: string; from?: string; to?: string }): Promise<HomestatsReport> {
    return this.request<HomestatsReport>("GET", "/api/report", { query: range, timeoutMs: 30_000 });
  }

  now(): Promise<HomestatsNow> {
    return this.request<HomestatsNow>("GET", "/api/now");
  }

  disk(): Promise<HomestatsDisk> {
    return this.request<HomestatsDisk>("GET", "/api/disk");
  }
}
