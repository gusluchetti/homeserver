/**
 * Everything the connector can change in the other apps. A new write shows up here as a failing test, so it is
 * added on purpose. The one DELETE is un-marking a title as played; nothing is ever removed from a library.
 */
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";

const CLIENTS = new URL("../src/clients/", import.meta.url);

test("the connector's writes are exactly these", () => {
  const writes = readdirSync(CLIENTS)
    .flatMap((file) =>
      readFileSync(new URL(file, CLIENTS), "utf8")
        .split("\n")
        .filter((line) => line.includes("this.request"))
        .flatMap((line) => {
          const path = /[`"](\/[^`"?]*)/.exec(line)?.[1]?.replace(/\$\{[^}]*\}/g, ":id") ?? "?";
          return [...line.matchAll(/"(POST|PUT|PATCH|DELETE)"/g)].map((m) => `${file} ${m[1]} ${path}`);
        }),
    )
    .sort();
  expect(writes).toEqual([
    "arr.ts POST /api/v3/command",
    "arr.ts POST /api/v3/command",
    "arr.ts POST /api/v3/command",
    "arr.ts POST /api/v3/movie",
    "arr.ts POST /api/v3/release",
    "arr.ts POST /api/v3/release/push",
    "arr.ts POST /api/v3/series",
    "arr.ts PUT /api/v3/movie/:id",
    "arr.ts PUT /api/v3/series/:id",
    "jellyfin.ts DELETE /UserPlayedItems/:id",
    "jellyfin.ts POST /UserPlayedItems/:id",
    "lidarr.ts POST /api/v1/album",
    "lidarr.ts POST /api/v1/command",
    "lidarr.ts POST /api/v1/release/push",
    "lidarr.ts PUT /api/v1/album/monitor",
    "lidarr.ts PUT /api/v1/artist/:id",
  ]);
});
