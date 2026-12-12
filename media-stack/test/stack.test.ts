/**
 * Rules of the stack that used to be prose. They run against the compose file as Docker reads it
 * (`docker compose config` with .env.example), the Caddyfile, the setup scripts and feeds.txt.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";

const ROOT = new URL("..", import.meta.url).pathname;
const read = (path: string): string => readFileSync(ROOT + path, "utf8");

type Port = { host_ip?: string; target: number; published: string; protocol: string };
type Volume = { type: string; source?: string; target: string; read_only?: boolean };
type Service = {
  image?: string;
  build?: { context: string };
  user?: string;
  restart?: string;
  read_only?: boolean;
  cap_drop?: string[];
  security_opt?: string[];
  healthcheck?: { test: string[] };
  environment?: Record<string, string>;
  ports?: Port[];
  volumes?: Volume[];
  networks?: Record<string, unknown>;
  logging?: { options?: Record<string, string> };
  mem_limit?: string;
};
type Stack = { services: Record<string, Service>; networks: Record<string, { internal?: boolean }> };

/** The stack with only .env.example filled in: nothing from the real .env or the shell reaches it. */
function render(): { stack: Stack; warnings: string } {
  const p = Bun.spawnSync(["docker", "compose", "--env-file", ".env.example", "-f", "compose.yaml", "config", "--format", "json"], {
    cwd: ROOT,
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" },
  });
  const warnings = p.stderr.toString();
  if (p.exitCode !== 0) throw new Error(`docker compose config failed:\n${warnings}`);
  return { stack: JSON.parse(p.stdout.toString()) as Stack, warnings };
}

const { stack, warnings } = render();
const services = Object.entries(stack.services);
const example = Object.fromEntries(
  read(".env.example")
    .split("\n")
    .filter((l) => /^[A-Z_]+=/.test(l))
    .map((l) => [l.slice(0, l.indexOf("=")), (l.slice(l.indexOf("=") + 1).split("#")[0] ?? "").trim()]),
);
const LAN = example.BIND_ADDR ?? "";
const TAILNET = example.TS_IP ?? "";
const DATA = example.DATA_ROOT ?? "";
const ID = `${example.PUID}:${example.PGID}`;
/** The three apps built from this repo. */
const OWN = ["media-mcp", "homestats", "digest"];
/** Names of the services that break `rule`, for a readable failure. */
const failing = (rule: (name: string, s: Service) => boolean): string[] => services.filter(([name, s]) => !rule(name, s)).map(([name]) => name);

describe("compose.yaml", () => {
  test(".env.example sets every variable the stack reads", () => {
    expect(warnings).not.toContain("is not set");
  });

  test("every service has a health check, in compose or in the image it builds", () => {
    /** Images from elsewhere that ship their own HEALTHCHECK. */
    const shipped = new Set(["recyclarr"]);
    const inDockerfile = (s: Service): boolean => s.build !== undefined && /^HEALTHCHECK /m.test(readFileSync(`${s.build.context}/Dockerfile`, "utf8"));
    expect(failing((name, s) => s.healthcheck !== undefined || inDockerfile(s) || shipped.has(name))).toEqual([]);
  });

  test("every image is pinned to a version", () => {
    expect(failing((_, s) => /:[^:/]*\d[^:/]*$/.test(s.image ?? "") && !/:(latest|stable|nightly|develop|edge)$/.test(s.image ?? ""))).toEqual([]);
  });

  test("every service restarts by itself and rotates its logs", () => {
    expect(failing((_, s) => s.restart === "unless-stopped" && s.logging?.options?.["max-size"] !== undefined)).toEqual([]);
  });

  test("every service has a memory limit, so one that leaks cannot fill the machine", () => {
    expect(failing((_, s) => Number(s.mem_limit) >= 64 * 2 ** 20)).toEqual([]);
  });

  test("web UIs listen on the LAN address only; the tailnet and the router see a fixed list of ports", () => {
    const published = services.flatMap(([name, s]) => (s.ports ?? []).map((p) => ({ where: p.host_ip ?? "everywhere", port: `${name}:${p.published}/${p.protocol}` })));
    const at = (where: string): string[] => published.filter((p) => p.where === where).map((p) => p.port).sort();
    expect(at(TAILNET)).toEqual(["caddy:443/tcp", "samba:445/tcp"]);
    // Forwarded on the router: torrent and Soulseek peers.
    expect(at("everywhere")).toEqual([`qbittorrent:${example.TORRENT_PORT}/tcp`, `qbittorrent:${example.TORRENT_PORT}/udp`, `slskd:${example.SLSK_PORT}/tcp`]);
    expect(published.filter((p) => ![LAN, TAILNET, "everywhere"].includes(p.where))).toEqual([]);
  });

  test("services reached only from inside the stack publish no port", () => {
    for (const name of ["media-mcp", "homestats", "socket-proxy", "miniflux-db", "cloudflared"]) expect(stack.services[name]?.ports ?? []).toEqual([]);
  });

  test("services run as PUID:PGID unless listed here with a reason", () => {
    const exempt = new Set([
      "jellyfin", // its existing config and data files are root-owned
      "kavita", // the image has no PUID support
      "caddy", // all capabilities dropped except NET_BIND_SERVICE
      "cloudflared", // image runs as nonroot, all capabilities dropped
      "socket-proxy", // needs the Docker socket; read-only and on its own internal network
      "miniflux", // image runs as nobody
      "miniflux-db", // Postgres owns its volume
      "samba", // smbd maps the share to SMB_USER with UID_<user>=PUID
    ]);
    const asUser = (s: Service): boolean => s.user === ID || (s.environment?.PUID === example.PUID && s.environment.PGID === example.PGID);
    expect(failing((name, s) => asUser(s) || exempt.has(name))).toEqual([]);
  });

  test("services drop all capabilities and cannot gain new ones, unless listed here", () => {
    // Images that start as root to set themselves up (linuxserver s6, Postgres, smbd), plus the ones not yet tried without capabilities.
    const exempt = new Set(["jellyfin", "qbittorrent", "prowlarr", "sonarr", "radarr", "lidarr", "bazarr", "slskd", "soularr", "recyclarr", "socket-proxy", "miniflux-db", "samba", "kavita"]);
    expect(failing((name, s) => (s.cap_drop?.includes("ALL") === true && s.security_opt?.includes("no-new-privileges:true") === true) || exempt.has(name))).toEqual([]);
  });

  test("downloaders and library managers share one /data mount, so imports are hardlinks", () => {
    for (const name of ["qbittorrent", "sonarr", "radarr", "lidarr"]) {
      expect(stack.services[name]?.volumes?.find((v) => v.target === "/data")?.source).toBe(DATA);
    }
  });

  test("the Docker socket is read-only, GET-only, and reachable by homestats alone", () => {
    const proxy = stack.services["socket-proxy"];
    expect(proxy?.environment).toMatchObject({ CONTAINERS: "1", POST: "0" });
    expect(proxy?.volumes?.find((v) => v.target === "/var/run/docker.sock")?.read_only).toBe(true);
    expect(stack.networks.dockerapi?.internal).toBe(true);
    expect(services.filter(([, s]) => "dockerapi" in (s.networks ?? {})).map(([name]) => name).sort()).toEqual(["homestats", "socket-proxy"]);
    expect(services.filter(([, s]) => s.volumes?.some((v) => v.source === "/var/run/docker.sock")).map(([name]) => name)).toEqual(["socket-proxy"]);
  });

  test("the apps built here run locked down, and their image tag is their package version", () => {
    for (const name of OWN) {
      const s = stack.services[name];
      expect(s).toMatchObject({ read_only: true, cap_drop: ["ALL"], security_opt: ["no-new-privileges:true"], user: ID });
      const { version } = JSON.parse(read(`${name}/package.json`)) as { version: string };
      expect(s?.image).toBe(`${name}:${version}`);
    }
    const mcp = JSON.parse(read("media-mcp/package.json")) as { version: string };
    expect(read("media-mcp/src/server.ts")).toContain(`name: "media-mcp", version: "${mcp.version}"`);
  });
});

describe("Caddyfile", () => {
  const sites = [...read("caddy/Caddyfile").matchAll(/^(\S+)\.\{\$HOME_DOMAIN\} \{\n([^}]*)\}/gm)].map((m) => ({ name: m[1] ?? "", body: m[2] ?? "" }));

  test("every site gets the shared TLS setup and proxies to a port its service listens on", () => {
    expect(sites.length).toBeGreaterThan(0);
    for (const site of sites) {
      expect(site.body).toContain("import secure");
      const [, service = "", port = ""] = /reverse_proxy (\S+):(\d+)/.exec(site.body) ?? [];
      const targets = (stack.services[service]?.ports ?? []).map((p) => String(p.target));
      expect({ site: site.name, service, known: targets.includes(port) }).toEqual({ site: site.name, service, known: true });
    }
  });
});

describe("setup scripts", () => {
  const scripts = readdirSync(`${ROOT}scripts`).filter((f) => f.endsWith(".py"));

  test("each one says what it does, reads only variables .env.example has, and never prints a secret", () => {
    const p = Bun.spawnSync(["python3", "-I", `${ROOT}test/check_scripts.py`, `${ROOT}.env.example`, ...scripts.map((f) => `${ROOT}scripts/${f}`)]);
    expect(p.stderr.toString()).toBe("");
    expect(JSON.parse(p.stdout.toString())).toEqual([]);
  });
});

describe("config/miniflux/feeds.txt", () => {
  test("every line is `category | name | url`, with an optional keep: or block: filter", () => {
    const lines = read("config/miniflux/feeds.txt").split("\n").filter((l) => l.trim() && !l.startsWith("#"));
    const bad = lines.filter((l) => {
      // The filter is everything after the third "|": it is a regex and may contain "|" itself.
      const [category, name, url, ...rest] = l.split("|").map((f) => f.trim());
      const filter = rest.length ? rest.join("|") : undefined;
      return !category || !name || !/^https?:\/\/\S+$/.test(url ?? "") || (filter !== undefined && !/^(keep|block):\S/.test(filter));
    });
    expect(bad).toEqual([]);
  });
});
