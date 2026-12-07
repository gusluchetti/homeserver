// Usage: docker compose exec media-mcp bun run scripts/revoke-tokens.ts
// Revokes every access and refresh token; every client must sign in again. Run after rotating the passphrase.
import { openDb } from "../src/db.js";
const db = openDb(`${process.env.STATE_DIR ?? "/state"}/media-mcp.db`);
const n = db.run("UPDATE tokens SET revoked = 1 WHERE revoked = 0").changes;
console.log(`Revoked ${n} token(s).`);
