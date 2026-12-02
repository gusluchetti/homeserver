import { JsonClient, type ClientOptions } from "./http.js";

/** Read-only client for the internal homestats API (media network, bearer token). Responses are our own data. */
export class HomestatsClient extends JsonClient {
  constructor(opts: ClientOptions) {
    super("homestats", opts, (key) => ({ Authorization: `Bearer ${key}` }));
  }

  report(range: { date?: string; from?: string; to?: string }): Promise<{ report: Record<string, any>; text: string }> {
    return this.request("GET", "/api/report", range, undefined, 30_000);
  }

  now(): Promise<Record<string, any>> {
    return this.request("GET", "/api/now");
  }

  disk(): Promise<Record<string, any>> {
    return this.request("GET", "/api/disk");
  }
}
