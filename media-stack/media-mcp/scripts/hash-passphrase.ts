// Usage: bun run hash-passphrase   (prompts twice, nothing is echoed or stored)
export {};
// Writes MCP_PASSPHRASE_HASH into media-stack/.env (or the path given as the first argument); the hash is never printed.

function readHidden(prompt: string): Promise<string> {
  return new Promise((resolve) => {
    process.stdout.write(prompt);
    if (!process.stdin.isTTY) {
      let buf = "";
      process.stdin.on("data", (d) => (buf += d));
      process.stdin.on("end", () => resolve(buf.split("\n")[0] ?? ""));
      return;
    }
    let value = "";
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding("utf8");
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n" || ch === "\u0004") {
          process.stdin.setRawMode(false);
          process.stdin.pause();
          process.stdin.off("data", onData);
          process.stdout.write("\n");
          resolve(value);
          return;
        }
        if (ch === "\u0003") process.exit(130);
        if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
        else value += ch;
      }
    };
    process.stdin.on("data", onData);
  });
}

const a = await readHidden("New passphrase (min 12 characters): ");
if (a.length < 12) {
  console.error("Too short: use at least 12 characters (a few random words work well).");
  process.exit(1);
}
const b = await readHidden("Repeat passphrase: ");
if (a !== b) {
  console.error("Passphrases do not match.");
  process.exit(1);
}
const hash = await Bun.password.hash(a, { algorithm: "argon2id" });
const line = `MCP_PASSPHRASE_HASH='${hash}'`; // single quotes keep Docker Compose from expanding the `$` signs

const envPath = process.argv[2] ?? new URL("../../.env", import.meta.url).pathname;
const file = Bun.file(envPath);
if (await file.exists()) {
  const text = await file.text();
  const next = /^MCP_PASSPHRASE_HASH=.*$/m.test(text) ? text.replace(/^MCP_PASSPHRASE_HASH=.*$/m, () => line) : `${text.replace(/\n*$/, "\n")}${line}\n`;
  await Bun.write(envPath, next);
  console.log(`Saved the hash to ${envPath}. Restart the service to apply: docker compose up -d media-mcp`);
  console.log("If you changed an existing passphrase, also revoke old sessions: docker compose exec media-mcp bun run scripts/revoke-tokens.ts");
} else {
  console.log(`\n${envPath} not found. Add this line to your .env yourself:\n\n${line}`);
}
