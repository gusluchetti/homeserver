import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import http from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { DEFAULT_REDIRECT_URIS, loadConfig, type Config } from "../src/config.js";
import { openDb } from "../src/db.js";
import { isAllowedRedirect, MAX_FAILURES, MediaOAuthProvider } from "../src/oauth.js";
import { createApp, createBackends } from "../src/server.js";
import { fx, mockFetch } from "./helpers.js";

const PASS = "correct horse battery staple";
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
/** A second MCP client's hosted callback, as MCP_REDIRECT_URIS would add it. */
const OTHER_CLIENT = "https://other-ai.example/oauth/callback";
const HOSTED = [...DEFAULT_REDIRECT_URIS, OTHER_CLIENT];

let base = "";
let server: http.Server;
let db: ReturnType<typeof openDb>;

beforeAll(async () => {
  server = http.createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as any).port}`;
  const hash = await Bun.password.hash(PASS, { algorithm: "argon2id", memoryCost: 1024, timeCost: 1 });
  const svc = { url: "http://x", apiKey: "k" };
  const config: Config = { port: 0, publicBaseUrl: new URL(base), stateDir: "", timezone: "UTC", sonarr: svc, radarr: svc, jellyfin: svc, lidarr: svc, prowlarr: svc, homestats: svc, passphraseHash: hash, redirectUris: HOSTED, dailyRequestLimit: 10 };
  db = openDb(":memory:");
  const provider = new MediaOAuthProvider(db, { mcpResource: new URL("/mcp", base), passphraseHash: hash, redirectUris: HOSTED });
  const f = mockFetch({
    "GET /api/v3/series/lookup": fx("sonarr-lookup-monster"),
    "GET /api/v3/movie/lookup": fx("radarr-lookup-monster"),
    "GET /api/v3/series": [],
    "GET /api/v3/movie": [],
    "GET /api/v3/queue": { records: [] },
  });
  server.on("request", createApp({ config, db, provider, backends: createBackends(config, f) }));
});
afterAll(() => void server.close());

const b64url = (b: Buffer) => b.toString("base64url");
function pkce() {
  const verifier = b64url(randomBytes(32));
  return { verifier, challenge: b64url(createHash("sha256").update(verifier).digest()) };
}
const form = (o: Record<string, string>) => new URLSearchParams(o);

async function register(redirect = REDIRECT) {
  const r = await fetch(`${base}/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "Claude", redirect_uris: [redirect], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }),
  });
  return { status: r.status, body: await r.json() };
}

async function startAuthorize(clientId: string, challenge: string, redirect = REDIRECT, extra: Record<string, string> = {}) {
  const u = new URL(`${base}/authorize`);
  Object.entries({ response_type: "code", client_id: clientId, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: "S256", state: "st123", resource: `${base}/mcp`, ...extra }).forEach(([k, v]) => u.searchParams.set(k, v));
  const r = await fetch(u, { redirect: "manual" });
  const html = await r.text();
  return { status: r.status, html, pending: /name="pending" value="([^"]+)"/.exec(html)?.[1] ?? "" };
}

const login = (pending: string, passphrase: string, action = "approve") =>
  fetch(`${base}/login`, { method: "POST", redirect: "manual", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: form({ pending, passphrase, action }) });

async function fullFlow() {
  const reg = await register();
  const clientId = reg.body.client_id as string;
  const { verifier, challenge } = pkce();
  const a = await startAuthorize(clientId, challenge);
  const l = await login(a.pending, PASS);
  const loc = new URL(l.headers.get("location")!);
  const code = loc.searchParams.get("code")!;
  return { clientId, verifier, code, loc };
}
const tokenReq = (o: Record<string, string>) => fetch(`${base}/token`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: form(o) });
const exchange = (f: { clientId: string; verifier: string; code: string }) =>
  tokenReq({ grant_type: "authorization_code", code: f.code, redirect_uri: REDIRECT, client_id: f.clientId, code_verifier: f.verifier, resource: `${base}/mcp` });
const resetLock = () => db.run("DELETE FROM login_failures");

describe("redirect allowlist", () => {
  test.each([
    ["https://claude.ai/api/mcp/auth_callback", true],
    ["https://claude.com/api/mcp/auth_callback", true],
    ["http://localhost:3118/callback", true],
    ["http://127.0.0.1:54321/callback", true],
    ["http://[::1]:8080/cb", true],
    ["https://claude.ai/other", false],
    ["https://evil.example/api/mcp/auth_callback", false],
    ["http://localhost.evil.com/callback", false],
    ["https://localhost/callback", false],
    ["https://claude.ai.evil.com/api/mcp/auth_callback", false],
    ["https://user@claude.ai/api/mcp/auth_callback", false],
    ["javascript:alert(1)", false],
    ["not a url", false],
    [OTHER_CLIENT, true],
    ["https://other-ai.example/elsewhere", false],
  ])("%s -> %p", (uri, ok) => expect(isAllowedRedirect(uri, HOSTED)).toBe(ok));

  test("MCP_REDIRECT_URIS replaces the default list; unset means Claude's callbacks; only https URLs are accepted", () => {
    const env = { PUBLIC_BASE_URL: "https://mcp.example", SONARR_URL: "u", SONARR_API_KEY: "k", RADARR_URL: "u", RADARR_API_KEY: "k", JELLYFIN_URL: "u", JELLYFIN_API_KEY: "k", LIDARR_URL: "u", LIDARR_API_KEY: "k", PROWLARR_URL: "u", PROWLARR_API_KEY: "k", HOMESTATS_URL: "u", HOMESTATS_TOKEN: "k", MCP_PASSPHRASE_HASH: "h" };
    expect(loadConfig(env).redirectUris).toEqual(DEFAULT_REDIRECT_URIS);
    expect(loadConfig({ ...env, MCP_REDIRECT_URIS: ` ${OTHER_CLIENT} , https://b.example/cb ` }).redirectUris).toEqual([OTHER_CLIENT, "https://b.example/cb"]);
    for (const bad of ["http://other-ai.example/cb", "https://user@other-ai.example/cb", "not a url"]) expect(() => loadConfig({ ...env, MCP_REDIRECT_URIS: bad })).toThrow("MCP_REDIRECT_URIS");
  });
});

describe("discovery", () => {
  test("unauthenticated /mcp answers 401 with a resource_metadata pointer", async () => {
    const r = await fetch(`${base}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: "{}" });
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toContain(`resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`);
    const g = await fetch(`${base}/mcp`);
    expect(g.status).toBe(401);
  });

  test("protected-resource and authorization-server metadata", async () => {
    const pr: any = await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json();
    expect(pr.resource).toBe(`${base}/mcp`);
    expect(pr.authorization_servers[0]).toStartWith(base);
    const as: any = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
    expect(as.registration_endpoint).toBe(`${base}/register`);
    expect(as.code_challenge_methods_supported).toEqual(["S256"]);
    expect(as.token_endpoint_auth_methods_supported).toContain("none");
    expect(as.grant_types_supported).toEqual(expect.arrayContaining(["authorization_code", "refresh_token"]));
  });

  test("healthz is open", async () => expect((await fetch(`${base}/healthz`)).status).toBe(200));
});

describe("dynamic client registration", () => {
  test("accepts configured and loopback redirects, rejects anything else", async () => {
    expect((await register(REDIRECT)).status).toBe(201);
    expect((await register("http://localhost:3118/callback")).status).toBe(201);
    expect((await register(OTHER_CLIENT)).status).toBe(201);
    for (const bad of ["https://evil.example/cb", "http://localhost.evil.com/cb", "https://claude.ai/elsewhere"]) {
      const r = await register(bad);
      expect(r.status).toBe(400);
      expect(r.body.error).toBe("invalid_client_metadata");
    }
  });
});

describe("authorization code flow", () => {
  test("passphrase sign-in -> code -> tokens (PKCE) -> refresh rotation -> replay revokes", async () => {
    resetLock();
    const f = await fullFlow();
    expect(f.loc.origin + f.loc.pathname).toBe(REDIRECT);
    expect(f.loc.searchParams.get("state")).toBe("st123");

    const t = await exchange(f);
    expect(t.status).toBe(200);
    const tok: any = await t.json();
    expect(tok).toMatchObject({ token_type: "Bearer", expires_in: 3600 });
    expect(tok.access_token).toStartWith("mat_");
    expect(tok.refresh_token).toStartWith("mrt_");

    // tokens are stored hashed
    expect(db.query("SELECT COUNT(*) AS n FROM tokens WHERE token_hash IN (?, ?)").get(tok.access_token, tok.refresh_token)).toEqual({ n: 0 });

    // refresh rotates
    const r1 = await tokenReq({ grant_type: "refresh_token", refresh_token: tok.refresh_token, client_id: f.clientId });
    expect(r1.status).toBe(200);
    const tok2: any = await r1.json();
    expect(tok2.refresh_token).not.toBe(tok.refresh_token);

    // replaying the rotated token fails with invalid_grant and burns the new tokens too
    const replay = await tokenReq({ grant_type: "refresh_token", refresh_token: tok.refresh_token, client_id: f.clientId });
    expect(replay.status).toBe(400);
    expect((await replay.json()).error).toBe("invalid_grant");
    const dead = await fetch(`${base}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${tok2.access_token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: "{}" });
    expect(dead.status).toBe(401);
  });

  test("wrong PKCE verifier is rejected", async () => {
    resetLock();
    const f = await fullFlow();
    const r = await exchange({ ...f, verifier: b64url(randomBytes(32)) });
    expect(r.status).toBe(400);
    expect((await r.json()).error).toBe("invalid_grant");
  });

  test("an authorization code works once; reuse is rejected", async () => {
    resetLock();
    const f = await fullFlow();
    expect((await exchange(f)).status).toBe(200);
    const again = await exchange(f);
    expect(again.status).toBe(400);
  });

  test("a code cannot be redeemed by another client", async () => {
    resetLock();
    const f = await fullFlow();
    const other = await register();
    const r = await exchange({ ...f, clientId: other.body.client_id });
    expect(r.status).toBe(400);
  });

  test("expired access tokens are refused", async () => {
    resetLock();
    const f = await fullFlow();
    const tok: any = await (await exchange(f)).json();
    db.run("UPDATE tokens SET expires_at = 1 WHERE kind = 'access'");
    const r = await fetch(`${base}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${tok.access_token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: "{}" });
    expect(r.status).toBe(401);
  });

  test("cancel sends access_denied back to the client without checking the passphrase", async () => {
    const reg = await register();
    const a = await startAuthorize(reg.body.client_id, pkce().challenge);
    const r = await login(a.pending, "", "deny");
    expect(r.status).toBe(302);
    expect(new URL(r.headers.get("location")!).searchParams.get("error")).toBe("access_denied");
  });

  test("the sign-in page names the redirect host and sets anti-framing headers", async () => {
    const reg = await register();
    const a = await startAuthorize(reg.body.client_id, pkce().challenge);
    expect(a.status).toBe(200);
    expect(a.html).toContain("claude.ai");
    const raw = await fetch(`${base}/authorize?response_type=code&client_id=${reg.body.client_id}&redirect_uri=${encodeURIComponent(REDIRECT)}&code_challenge=${pkce().challenge}&code_challenge_method=S256`);
    expect(raw.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(raw.headers.get("cache-control")).toBe("no-store");
  });

  test("pressing Enter in the passphrase box approves: Approve is the first submit button in the form", async () => {
    const reg = await register();
    const a = await startAuthorize(reg.body.client_id, pkce().challenge);
    const buttons = [...a.html.matchAll(/<button[^>]*type="submit"[^>]*value="(\w+)"/g)].map((m) => m[1]);
    expect(buttons).toEqual(["approve", "deny"]); // browsers use the first one for implicit (Enter) submission
  });

  test("an authorize request for an unregistered redirect is not shown a form", async () => {
    const reg = await register();
    const a = await startAuthorize(reg.body.client_id, pkce().challenge, "https://evil.example/cb");
    expect(a.pending).toBe("");
    expect(a.status).toBe(400);
  });

  test("a different resource is refused", async () => {
    const reg = await register();
    const a = await startAuthorize(reg.body.client_id, pkce().challenge, REDIRECT, { resource: "https://other.example/mcp" });
    expect(a.pending).toBe("");
  });
});

describe("passphrase lockout", () => {
  test("wrong passphrase re-shows the form; repeated failures lock sign-in even for the right passphrase", async () => {
    resetLock();
    const reg = await register();
    const a = await startAuthorize(reg.body.client_id, pkce().challenge);
    for (let i = 0; i < MAX_FAILURES; i++) {
      const r = await login(a.pending, "wrong-" + i);
      expect(r.status).toBe(401);
      expect(await r.text()).toContain("Incorrect passphrase");
    }
    const locked = await login(a.pending, PASS);
    expect(locked.status).toBe(429);
    expect(Number(locked.headers.get("retry-after"))).toBeGreaterThan(0);
    // lock expires after the window
    db.run("UPDATE login_failures SET ts = ts - 1000");
    expect((await login(a.pending, PASS)).status).toBe(302);
  }, 20_000);

  test("an unknown or expired pending request is rejected", async () => {
    expect((await login("pa_nope", PASS)).status).toBe(400);
  });
});

describe("end to end with the official MCP client", () => {
  test("OAuth token -> initialize -> list tools -> call a tool", async () => {
    resetLock();
    const f = await fullFlow();
    const tok: any = await (await exchange(f)).json();
    const client = new Client({ name: "e2e", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${tok.access_token}` } } }));
    expect(client.getServerVersion()?.name).toBe("media-mcp");
    expect(client.getInstructions()).toContain("search_media");
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toContain("request_media");
    const r: any = await client.callTool({ name: "search_media", arguments: { query: "Monster" } });
    expect(r.structuredContent.results[0].tmdbId).toBe(30981);
    await client.close();
    // the call was attributed to the OAuth client in the audit log
    expect((db.query("SELECT client_id FROM audit ORDER BY id DESC LIMIT 1").get() as any).client_id).toBe(f.clientId);
  });
});
