import { readFileSync } from "node:fs";
import type { FetchLike } from "../src/clients/http.js";

export const fx = <T = any>(name: string): T => JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8"));

export type Handler = (url: URL, init?: RequestInit) => unknown;
export interface Call {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  body: any;
}

/** fetch stand-in routed by "METHOD /path". Unknown routes return 404 so a missing mock fails loudly. */
export function mockFetch(routes: Record<string, Handler | unknown>): FetchLike & { calls: Call[] } {
  const calls: Call[] = [];
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const method = (init?.method ?? "GET").toUpperCase();
    calls.push({
      method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>)),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    const h = routes[`${method} ${url.pathname}`];
    if (h === undefined) return new Response("not mocked", { status: 404 });
    const out = typeof h === "function" ? await (h as Handler)(url, init) : h;
    return out instanceof Response ? out : new Response(JSON.stringify(out), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as FetchLike & { calls: Call[] };
  f.calls = calls;
  return f;
}
