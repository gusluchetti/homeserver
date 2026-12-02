# RUNBOOK

## Operate
- Start/refresh: `docker compose up -d` (from this folder). Optional subtitles: `--profile subtitles`.
- Update an app: change its pinned tag in `compose.yaml`, `docker compose pull <svc> && docker compose up -d <svc>`. Bump one at a time; DB migrations are one-way.
- Recyclarr (v9 runs as a server; daily sync 03:00 set in `config/recyclarr/settings.yml`): sync now with `docker compose exec recyclarr recyclarr sync` (add `--preview` for a dry run). Profiles via `trash_id`, TRaSH naming (Jellyfin variants: `[tvdbid-…]` series folders, `[tmdbid-…]` movie folders) in `config/recyclarr/recyclarr.yml`. Uses 1.1.1.1 DNS (ISP DNS times out on github.com).
- Re-link Seerr to Sonarr/Radarr (idempotent): `python3 -I scripts/configure-anime-tags.py && python3 -I scripts/configure-seerr.py`.

## Library layout (anime is a tag, not a folder)
- Only two video folders and Jellyfin libraries: `/data/media/tv` (TV Shows) and `/data/media/movies` (Movies). Anime series live in tv, anime movies in movies. Do not add anime folders or libraries back.
- Anime = Sonarr/Radarr tag `anime` + quality profile `[Anime] Standard` (+ Sonarr series type Anime). Auto Tagging rule "Anime" (Sonarr: series type Anime; Radarr: genre Animation + original language Japanese) tags them however they were added; `scripts/configure-anime-tags.py` recreates it.
- Seerr routes anime series to tv with series type anime, the anime profile and the tag. Seerr has no anime routing for movies: media-mcp requests anime movies with the `[Anime]` profile; a movie requested in the Seerr UI gets `Standard` (change it in Radarr if needed).
- Jellyfin metadata: TV Shows = TheTVDB, TheMovieDb, AniList (matches Sonarr's TVDB numbering and the `[tvdbid-…]` folders); Movies = TheMovieDb, OMDb, AniList. Nothing is saved next to the media (SaveLocalMetadata off). Plugins: TheTVDB, AniList, AniDB.
- Full metadata reset: Dashboard -> Libraries -> ⋯ -> Refresh metadata -> "Replace all metadata" + "Replace existing images". Watch history is keyed by provider ids and can drop when ids change: snapshot played/resume state first (`/Users/{id}/Items?Recursive=true&IncludeItemTypes=Episode,Movie&EnableUserData=true`).

## Quality profiles (Recyclarr, `config/recyclarr/recyclarr.yml`)
- Sonarr and Radarr each have exactly two: `Standard` and `[Anime] Standard` (TRaSH WEB-1080p / HD Bluray + WEB / [Anime] Remux-1080p custom formats and scores, qualities overridden). Stock profiles were deleted.
- Never below 720p; 2160p > 1080p > 720p, so a search grabs the best available. Upgrades stop at 1080p (disk); set `until_quality: 2160p` for 4K upgrades. No 4K remuxes; DV without HDR fallback scored -10000.
- After editing the YAML: `docker compose restart recyclarr` (the v9 server reads the config at start), then `docker compose exec recyclarr recyclarr sync --preview`, then without `--preview`.

## Private HTTPS names (Caddy, tailnet only)
- `https://{jellyfin,seerr,sonarr,radarr,prowlarr,qbit}.home.luchetti.dev` -> DNS A records (Cloudflare, DNS-only) point at the server's Tailscale IP (`TS_IP`), so only tailnet devices connect.
- Caddy (`caddy/`) listens on `${TS_IP}:443`, gets Let's Encrypt certs via Cloudflare DNS-01 using `CF_DNS_TOKEN` (Zone DNS Edit on luchetti.dev only). Certs live in the `media_caddy_data` volume.
- The previous `tailscale serve` rule on 443 (-> 127.0.0.1:18789) was moved to port 8444: `https://arch-temk2.taild0b9e4.ts.net:8444`.
- Add a service: add a DNS A record `<name>.home.luchetti.dev` -> TS_IP and a block in `caddy/Caddyfile`, then `docker compose restart caddy`.
- Rotate the DNS token: create a new one, update `.env`, `docker compose up -d caddy`, delete the old token in Cloudflare.

## UI-only steps still open
- Seerr: notifications (optional).
- Prowlarr: tag indexers that need Cloudflare solving with `flaresolverr`.
- qBittorrent: category save paths set in categories.json, AutoTMM on.

## Claude connector (media-mcp) — public, only for Claude
- URL: `https://media-mcp.luchetti.dev/mcp` (Claude: Settings -> Connectors -> Add custom connector; Claude Code: `claude mcp add --transport http media https://media-mcp.luchetti.dev/mcp`).
- Path: Cloudflare tunnel `media` (remotely managed, only route `media-mcp.luchetti.dev -> http://media-mcp:8787`) -> `cloudflared` container (`CLOUDFLARE_TUNNEL_TOKEN`). The donguri tunnel is separate.
- Firewall: zone luchetti.dev, custom rule "media-mcp access control" blocks everything on that host except Anthropic's outbound ranges (160.79.104.0/21, 153.61.208.0/20, see platform.claude.com/docs/en/api/ip-addresses), the home IP, and `/authorize` + `/login` (browser sign-in). If Claude Code on this machine gets 403 the home IP changed: update the rule.
- Sign-in: passphrase (argon2id hash in `.env` as `MCP_PASSPHRASE_HASH`), 5 failures -> 15 min lockout. Tokens: access 1 h, refresh 30 days (rotating).
- Change passphrase: `cd media-mcp && bun run hash-passphrase`, then `docker compose up -d media-mcp`.
- Sign out every device now: `docker compose exec media-mcp bun run scripts/revoke-tokens.ts` (or stop `cloudflared` to cut access entirely).
- Daily request limit: `MCP_DAILY_REQUEST_LIMIT` (default 10). Audit of every tool call: table `audit` in `${APPDATA}/media-mcp/media-mcp.db`.
- Code + tests: `cd media-mcp && bun test` (mocked fixtures); rebuild with `docker compose build media-mcp && docker compose up -d media-mcp`.

## GPU transcoding
- Jellyfin gets the RTX 3050 through CDI (`devices: nvidia.com/gpu=all`, nvidia-container-toolkit generates `/var/run/cdi/nvidia.yaml`); no Docker runtime config. Jellyfin: Playback -> Transcoding = NVENC, HW decode h264/hevc/mpeg2/vc1/vp8/vp9/av1, tone mapping on.
- After an NVIDIA driver update, if Jellyfin fails to start: `sudo nvidia-ctk cdi generate --output=/var/run/cdi/nvidia.yaml` (or reboot).
- Check: `docker exec jellyfin nvidia-smi`; during a transcode `nvidia-smi` lists `jellyfin-ffmpeg`.

## Known quirks
- Jellyfin keeps items whose files vanished when a library folder is completely empty (it assumes an unmounted drive). Delete such leftovers in the Jellyfin UI.
- Recyclarr v9 keeps its config loaded: a YAML change does nothing until `docker compose restart recyclarr` (a sync then reports "changes: none").

## Upgrades
- Done 2026-12-02: Sonarr 4.0.20, Prowlarr 3.1.0, Radarr 7.0.3, Jellyfin 10.10.3 -> 10.10.7 -> 12.4 (data, watch history and resume points verified after each).
- Jellyfin 12.4: AniDB 13 / AniList 15 reinstalled from the stable repo. qBittorrent 5.3.1, Recyclarr 9.0.0.
- Policy: latest versions, no lasting backups; a temporary copy during an upgrade is removed once verified.
- Future Jellyfin majors: read the release notes for plugin removal and required rescans first.
