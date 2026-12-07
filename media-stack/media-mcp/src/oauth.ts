/**
 * Minimal single-user OAuth 2.1 authorization server for the MCP endpoint.
 *
 * Plugs into the SDK's mcpAuthRouter (metadata, DCR, /authorize, /token, /revoke, PKCE S256).
 * The only human step is a passphrase form (argon2id hash) shown at /authorize.
 *  - redirect URIs: the hosted callbacks listed in MCP_REDIRECT_URIS (exact match) + loopback only
 *  - access tokens ~1 h, refresh tokens ~30 d, rotated on every use, stored as SHA-256 hashes
 *  - replaying a rotated refresh token or a used authorization code revokes the client's tokens
 *  - 5 failed passphrases in 15 minutes locks sign-in for 15 minutes (single user, so a global lock)
 */
import type { Database } from "bun:sqlite";
import express, { type Response, type Router } from "express";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import {
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidTargetError,
  InvalidTokenError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { AuthorizationParams, OAuthServerProvider } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type {
  OAuthClientInformationFull,
  OAuthTokenRevocationRequest,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { randomToken, sha256 } from "./crypto.js";
import { nowSec } from "./db.js";

export const ACCESS_TTL_SEC = 60 * 60;
export const REFRESH_TTL_SEC = 30 * 24 * 60 * 60;
const CODE_TTL_SEC = 5 * 60;
const PENDING_TTL_SEC = 10 * 60;
export const MAX_FAILURES = 5;
export const FAILURE_WINDOW_SEC = 15 * 60;
const MAX_CLIENTS = 500;
const SCOPE = "mcp";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Allowed redirect URIs: the configured hosted callbacks (exact) and loopback on any port (RFC 8252). */
export function isAllowedRedirect(uri: string, hosted: readonly string[]): boolean {
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (u.username || u.password || u.hash) return false;
  if (hosted.includes(uri)) return true;
  return u.protocol === "http:" && LOOPBACK_HOSTS.has(u.hostname);
}

const sameResource = (a: string | URL | null | undefined, b: URL): boolean => {
  if (!a) return true; // client did not send one
  return String(a).replace(/\/$/, "") === b.href.replace(/\/$/, "");
};

const ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => ENTITIES[c] ?? c);

export type LoginResult =
  | { ok: true; redirectTo: string }
  | { ok: false; reason: "expired" | "locked" | "invalid"; retryAfterSec?: number; pendingId?: string };

export interface ProviderOptions {
  /** URL of the protected MCP endpoint (the OAuth `resource`). */
  mcpResource: URL;
  passphraseHash: string;
  /** Hosted OAuth callbacks of the MCP clients allowed to connect, matched exactly. */
  redirectUris: readonly string[];
  verifyPassphrase?: (passphrase: string, hash: string) => Promise<boolean>;
}

interface TokenRow {
  token_hash: string;
  kind: "access" | "refresh";
  client_id: string;
  scopes: string;
  resource: string | null;
  expires_at: number;
  revoked: number;
}

export class MediaOAuthProvider implements OAuthServerProvider {
  readonly clientsStore: OAuthRegisteredClientsStore;
  private readonly verify: (p: string, h: string) => Promise<boolean>;

  constructor(
    private readonly db: Database,
    private readonly opts: ProviderOptions,
  ) {
    this.verify = opts.verifyPassphrase ?? ((p, h) => Bun.password.verify(p, h));
    this.clientsStore = {
      getClient: (clientId) => this.getClient(clientId),
      registerClient: (client) => this.registerClient(client),
    };
  }

  // ---- clients -----------------------------------------------------------------------------

  private getClient(clientId: string): OAuthClientInformationFull | undefined {
    const row = this.db.query<{ info_json: string }, [string]>("SELECT info_json FROM oauth_clients WHERE client_id = ?").get(clientId);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- our own JSON, written by registerClient below
    return row ? (JSON.parse(row.info_json) as OAuthClientInformationFull) : undefined;
  }

  private registerClient(
    client: Omit<OAuthClientInformationFull, "client_id" | "client_id_issued_at"> & { client_id?: string },
  ): OAuthClientInformationFull {
    const uris = client.redirect_uris;
    if (!uris.length) throw new InvalidClientMetadataError("redirect_uris is required");
    const bad = uris.find((u) => !isAllowedRedirect(u, this.opts.redirectUris));
    if (bad !== undefined) throw new InvalidClientMetadataError("redirect_uri is not allowed for this server");
    const grants = client.grant_types ?? ["authorization_code", "refresh_token"];
    if (grants.some((g) => g !== "authorization_code" && g !== "refresh_token"))
      throw new InvalidClientMetadataError("unsupported grant_types");

    const count = this.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM oauth_clients").get()?.n ?? 0;
    if (count >= MAX_CLIENTS) {
      // Drop the oldest clients that never obtained a token before refusing.
      this.db.run(
        `DELETE FROM oauth_clients WHERE client_id IN (
           SELECT client_id FROM oauth_clients
           WHERE client_id NOT IN (SELECT client_id FROM tokens)
           ORDER BY created_at ASC LIMIT 100)`,
      );
    }
    // The SDK's registration handler assigns client_id before calling this.
    if (!client.client_id) throw new InvalidClientMetadataError("client_id is missing");
    const full: OAuthClientInformationFull = { ...client, client_id: client.client_id };
    this.db.run("INSERT INTO oauth_clients (client_id, info_json, created_at) VALUES (?, ?, ?)", [
      full.client_id,
      JSON.stringify(full),
      nowSec(),
    ]);
    return full;
  }

  // ---- authorization -----------------------------------------------------------------------

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    if (!sameResource(params.resource, this.opts.mcpResource)) throw new InvalidTargetError("unknown resource");
    const id = randomToken("pa", 16);
    this.db.run(
      `INSERT INTO pending_authz (id, client_id, redirect_uri, code_challenge, state, scopes, resource, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        client.client_id,
        params.redirectUri,
        params.codeChallenge,
        params.state ?? null,
        (params.scopes?.length ? params.scopes : [SCOPE]).join(" "),
        params.resource ? String(params.resource) : null,
        nowSec(),
      ],
    );
    sendHtml(res, 200, loginPage({ pendingId: id, clientName: client.client_name, redirectUri: params.redirectUri }));
  }

  /** Called by the POST /login route. */
  async completeLogin(pendingId: string, action: string, passphrase: string): Promise<LoginResult> {
    const now = nowSec();
    this.db.run("DELETE FROM pending_authz WHERE created_at < ?", [now - PENDING_TTL_SEC]);
    const p = this.db
      .query<{ client_id: string; redirect_uri: string; code_challenge: string; state: string | null; scopes: string; resource: string | null }, [string]>("SELECT * FROM pending_authz WHERE id = ?")
      .get(pendingId);
    if (!p) return { ok: false, reason: "expired" };

    if (action === "deny") {
      this.db.run("DELETE FROM pending_authz WHERE id = ?", [pendingId]);
      return { ok: true, redirectTo: redirectWith(p.redirect_uri, { error: "access_denied", state: p.state }) };
    }

    const lock = this.lockState(now);
    if (lock) return { ok: false, reason: "locked", retryAfterSec: lock, pendingId };

    const good = passphrase.length > 0 && passphrase.length <= 256 && (await this.verify(passphrase, this.opts.passphraseHash).catch(() => false));
    if (!good) {
      this.db.run("INSERT INTO login_failures (ts) VALUES (?)", [now]);
      await Bun.sleep(400); // slow guessing even before lockout
      return { ok: false, reason: "invalid", pendingId };
    }
    this.db.run("DELETE FROM login_failures");
    this.db.run("DELETE FROM pending_authz WHERE id = ?", [pendingId]);

    const code = randomToken("mac", 32);
    this.db.run(
      `INSERT INTO auth_codes (code_hash, client_id, redirect_uri, code_challenge, scopes, resource, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [sha256(code), p.client_id, p.redirect_uri, p.code_challenge, p.scopes, p.resource, now + CODE_TTL_SEC],
    );
    return { ok: true, redirectTo: redirectWith(p.redirect_uri, { code, state: p.state }) };
  }

  /** Redirect URI of a pending request (used to re-render the form after a wrong passphrase). */
  pendingRedirect(pendingId: string): string | undefined {
    return this.db.query<{ redirect_uri: string }, [string]>("SELECT redirect_uri FROM pending_authz WHERE id = ?").get(pendingId)?.redirect_uri;
  }

  /** Seconds until sign-in unlocks, or 0 when open. */
  private lockState(now: number): number {
    const r = this.db
      .query<{ n: number; last: number | null }, [number]>("SELECT COUNT(*) AS n, MAX(ts) AS last FROM login_failures WHERE ts > ?")
      .get(now - FAILURE_WINDOW_SEC);
    if (r && r.n >= MAX_FAILURES && r.last) return Math.max(1, r.last + FAILURE_WINDOW_SEC - now);
    return 0;
  }

  // ---- code + token endpoints --------------------------------------------------------------

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, code: string): Promise<string> {
    const row = this.db
      .query<{ client_id: string; code_challenge: string }, [string]>("SELECT client_id, code_challenge FROM auth_codes WHERE code_hash = ?")
      .get(sha256(code));
    if (!row || row.client_id !== client.client_id) throw new InvalidGrantError("invalid authorization code");
    return row.code_challenge;
  }

  /** Parameters as the SDK passes them; the code verifier (third) is checked by the SDK against challengeForAuthorizationCode. */
  async exchangeAuthorizationCode(...[client, code, , redirectUri, resource]: Parameters<OAuthServerProvider["exchangeAuthorizationCode"]>): Promise<OAuthTokens> {
    const hash = sha256(code);
    const row = this.db
      .query<{ client_id: string; redirect_uri: string; scopes: string; resource: string | null; expires_at: number; used: number }, [string]>("SELECT * FROM auth_codes WHERE code_hash = ?")
      .get(hash);
    if (!row || row.client_id !== client.client_id) throw new InvalidGrantError("invalid authorization code");
    if (row.used) {
      this.revokeClient(client.client_id); // code replay: assume theft
      throw new InvalidGrantError("authorization code already used");
    }
    if (row.expires_at < nowSec()) throw new InvalidGrantError("authorization code expired");
    if (redirectUri && redirectUri !== row.redirect_uri) throw new InvalidGrantError("redirect_uri mismatch");
    if (resource && !sameResource(resource, this.opts.mcpResource)) throw new InvalidTargetError("unknown resource");
    const claimed = this.db.run("UPDATE auth_codes SET used = 1 WHERE code_hash = ? AND used = 0", [hash]);
    if (claimed.changes !== 1) throw new InvalidGrantError("authorization code already used");
    return this.issue(client.client_id, row.scopes, row.resource);
  }

  async exchangeRefreshToken(client: OAuthClientInformationFull, refreshToken: string): Promise<OAuthTokens> {
    const row = this.db.query<TokenRow, [string]>("SELECT * FROM tokens WHERE token_hash = ? AND kind = 'refresh'").get(sha256(refreshToken));
    if (!row || row.client_id !== client.client_id) throw new InvalidGrantError("invalid refresh token");
    if (row.revoked) {
      this.revokeClient(client.client_id); // rotated token reused: assume theft
      throw new InvalidGrantError("refresh token has been revoked");
    }
    if (row.expires_at < nowSec()) throw new InvalidGrantError("refresh token expired");
    this.db.run("UPDATE tokens SET revoked = 1 WHERE token_hash = ?", [row.token_hash]);
    return this.issue(row.client_id, row.scopes, row.resource);
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const row = this.db.query<TokenRow, [string]>("SELECT * FROM tokens WHERE token_hash = ? AND kind = 'access'").get(sha256(token));
    if (!row || row.revoked || row.expires_at < nowSec()) throw new InvalidTokenError("invalid or expired token");
    return {
      token,
      clientId: row.client_id,
      scopes: row.scopes.split(" "),
      expiresAt: row.expires_at,
      resource: row.resource ? new URL(row.resource) : undefined,
    };
  }

  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    this.db.run("UPDATE tokens SET revoked = 1 WHERE token_hash = ? AND client_id = ?", [
      sha256(request.token),
      client.client_id,
    ]);
  }

  // ---- helpers -----------------------------------------------------------------------------

  private issue(clientId: string, scopes: string, resource: string | null): OAuthTokens {
    const access = randomToken("mat");
    const refresh = randomToken("mrt");
    const now = nowSec();
    const ins = this.db.prepare(
      "INSERT INTO tokens (token_hash, kind, client_id, scopes, resource, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    this.db.transaction(() => {
      ins.run(sha256(access), "access", clientId, scopes, resource, now + ACCESS_TTL_SEC, now);
      ins.run(sha256(refresh), "refresh", clientId, scopes, resource, now + REFRESH_TTL_SEC, now);
    })();
    return { access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL_SEC, refresh_token: refresh, scope: scopes };
  }

  revokeClient(clientId: string): void {
    this.db.run("UPDATE tokens SET revoked = 1 WHERE client_id = ?", [clientId]);
  }

  /** Revoke every token (used by the ops script when the passphrase is rotated). */
  revokeAll(): number {
    return this.db.run("UPDATE tokens SET revoked = 1 WHERE revoked = 0").changes;
  }

  /** Housekeeping: drop expired rows. */
  prune(): void {
    const now = nowSec();
    this.db.run("DELETE FROM pending_authz WHERE created_at < ?", [now - PENDING_TTL_SEC]);
    this.db.run("DELETE FROM auth_codes WHERE expires_at < ?", [now - 3600]);
    this.db.run("DELETE FROM tokens WHERE expires_at < ?", [now - 7 * 86400]);
    this.db.run("DELETE FROM login_failures WHERE ts < ?", [now - 86400]);
    this.db.run("DELETE FROM audit WHERE ts < ?", [now - 90 * 86400]);
  }
}

// ---- login form + route ----------------------------------------------------------------------

function redirectWith(base: string, params: Record<string, string | null | undefined>): string {
  const u = new URL(base);
  for (const [k, v] of Object.entries(params)) if (v) u.searchParams.set(k, v);
  return u.href;
}

function sendHtml(res: Response, status: number, html: string): void {
  res
    .status(status)
    .set({
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
    })
    .send(html);
}

export function loginPage(o: { pendingId: string; clientName?: string; redirectUri: string; error?: string }): string {
  let host = "";
  try {
    host = new URL(o.redirectUri).host;
  } catch {
    host = "unknown";
  }
  const name = esc((o.clientName ?? "An MCP client").slice(0, 80));
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>Media server sign-in</title>
<style>
:root{color-scheme:light dark;--bg:#f6f6f4;--fg:#1b1b1a;--card:#fff;--line:#d9d9d4;--accent:#1f5fbf;--err:#b3261e}
@media (prefers-color-scheme:dark){:root{--bg:#141413;--fg:#ecece8;--card:#1e1e1c;--line:#3a3a36;--accent:#7aa7f0;--err:#f2867f}}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,sans-serif}
main{width:min(26rem,calc(100vw - 2rem));background:var(--card);border:1px solid var(--line);border-radius:12px;padding:1.5rem}
h1{font-size:1.2rem;margin:0 0 .5rem}p{margin:.4rem 0}.host{font-weight:600;word-break:break-all}
input{width:100%;box-sizing:border-box;padding:.7rem;margin:.8rem 0;border:1px solid var(--line);border-radius:8px;background:transparent;color:inherit;font:inherit}
.row{display:flex;flex-direction:row-reverse;gap:.6rem}button{flex:1;padding:.7rem;border-radius:8px;border:1px solid var(--line);background:transparent;color:inherit;font:inherit;cursor:pointer}
button.ok{background:var(--accent);border-color:var(--accent);color:#fff}.err{color:var(--err)}
</style></head><body><main>
<h1>Connect to your media server</h1>
<p><strong>${name}</strong> wants to search, request and check on media, music and server health.</p>
<p>It will be sent back to <span class="host">${esc(host)}</span> after you approve.</p>
${o.error ? `<p class="err" role="alert">${esc(o.error)}</p>` : ""}
<form method="post" action="/login" autocomplete="off">
<input type="hidden" name="pending" value="${esc(o.pendingId)}">
<label for="p">Passphrase</label>
<input id="p" name="passphrase" type="password" autocomplete="current-password" maxlength="256" autofocus>
<div class="row"><button class="ok" type="submit" name="action" value="approve">Approve</button><button type="submit" name="action" value="deny" formnovalidate>Cancel</button></div>
</form></main></body></html>`;
}

export function loginRouter(provider: MediaOAuthProvider): Router {
  const router = express.Router();
  router.post("/login", express.urlencoded({ extended: false, limit: "4kb" }), async (req, res) => {
    const body: unknown = req.body;
    const field = (k: string): string => {
      const v: unknown = typeof body === "object" && body !== null ? Reflect.get(body, k) : undefined;
      return typeof v === "string" ? v : "";
    };
    const pending = field("pending");
    const action = field("action") === "deny" ? "deny" : "approve";
    const passphrase = field("passphrase");
    const r = await provider.completeLogin(pending, action, passphrase);
    if (r.ok) {
      res.set("Cache-Control", "no-store").redirect(302, r.redirectTo);
      return;
    }
    if (r.reason === "expired") {
      sendHtml(res, 400, simplePage("This sign-in request expired. Start the connection again from your app."));
      return;
    }
    if (r.reason === "locked") {
      const mins = Math.ceil((r.retryAfterSec ?? 900) / 60);
      res.set("Retry-After", String(r.retryAfterSec ?? 900));
      sendHtml(res, 429, simplePage(`Too many failed attempts. Try again in about ${mins} minute${mins === 1 ? "" : "s"}.`));
      return;
    }
    // invalid passphrase: show the form again
    sendHtml(
      res,
      401,
      loginPage({ pendingId: pending, redirectUri: provider.pendingRedirect(pending) ?? "", error: "Incorrect passphrase." }),
    );
  });
  return router;
}

function simplePage(message: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Media server sign-in</title></head><body style="font:16px system-ui;max-width:28rem;margin:4rem auto;padding:0 1rem"><p>${esc(message)}</p></body></html>`;
}
