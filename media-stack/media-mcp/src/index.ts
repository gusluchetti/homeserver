import { loadConfig } from "./config.js";
import { openDb } from "./db.js";
import { MediaOAuthProvider } from "./oauth.js";
import { createApp, createBackends } from "./server.js";

const config = loadConfig();
const db = openDb(`${config.stateDir}/media-mcp.db`);
const provider = new MediaOAuthProvider(db, {
  mcpResource: new URL("/mcp", config.publicBaseUrl),
  passphraseHash: config.passphraseHash,
  redirectUris: config.redirectUris,
});
provider.prune();
setInterval(() => provider.prune(), 60 * 60 * 1000).unref();

const app = createApp({ config, db, provider, backends: createBackends(config) });
app.listen(config.port, "0.0.0.0", () => {
  console.log(`media-mcp listening on :${config.port} (public ${config.publicBaseUrl.origin}, daily request limit ${config.dailyRequestLimit})`);
});
