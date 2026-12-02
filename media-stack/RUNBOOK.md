# RUNBOOK

## Operate
- Start/refresh: `docker compose up -d` (from this folder).
- Update an app: change its pinned tag in `compose.yaml`, `docker compose pull <svc> && docker compose up -d <svc>`. Bump one at a time; DB migrations are one-way.
- Recyclarr (v9 runs as a server; daily sync 03:00 set in `config/recyclarr/settings.yml`): sync now with `docker compose exec recyclarr recyclarr sync` (add `--preview` for a dry run). Profiles via `trash_id`, TRaSH naming (Jellyfin variants: `[tvdbid-…]` series folders, `[tmdbid-…]` movie folders) in `config/recyclarr/recyclarr.yml`. Uses 1.1.1.1 DNS (ISP DNS times out on github.com).
- Re-link Seerr to Sonarr/Radarr (idempotent): `python3 -I scripts/configure-anime-tags.py && python3 -I scripts/configure-seerr.py`.
- Other idempotent setup scripts (read keys from `.env` / app configs, print no secrets): `scripts/block-dubs-anime.py` (custom format "Anime: Foreign dub (blocked)", -10000 in the anime profiles), `scripts/configure-lidarr.py` (see Music), `scripts/configure-bazarr.py` (see Subtitles), `scripts/configure-qbittorrent.py` (see Torrents).
- Health: every container has a health check (`docker ps` shows healthy/unhealthy); homestats emails when one stays unhealthy 10+ min.

## Library layout (anime is a tag, not a folder)
- Only two video folders and Jellyfin libraries: `/data/media/tv` (TV Shows) and `/data/media/movies` (Movies). Anime series live in tv, anime movies in movies. Do not add anime folders or libraries back. Music is `/data/media/music` (Jellyfin Music library, managed by Lidarr).
- Anime = Sonarr/Radarr tag `anime` + quality profile `[Anime] Standard` (+ Sonarr series type Anime). Auto Tagging rule "Anime" (Sonarr: series type Anime; Radarr: genre Animation + original language Japanese) tags them however they were added; `scripts/configure-anime-tags.py` recreates it.
- Seerr routes anime series to tv with series type anime, the anime profile and the tag. Seerr has no anime routing for movies: media-mcp requests anime movies with the `[Anime]` profile; a movie requested in the Seerr UI gets `Standard` (change it in Radarr if needed).
- Jellyfin metadata: TV Shows = TheTVDB, TheMovieDb, AniList (matches Sonarr's TVDB numbering and the `[tvdbid-…]` folders); Movies = TheMovieDb, OMDb, AniList. Nothing is saved next to the media (SaveLocalMetadata off). Plugins: TheTVDB, AniList, AniDB.
- Full metadata reset: Dashboard -> Libraries -> ⋯ -> Refresh metadata -> "Replace all metadata" + "Replace existing images". Watch history is keyed by provider ids and can drop when ids change: snapshot played/resume state first (`/Users/{id}/Items?Recursive=true&IncludeItemTypes=Episode,Movie&EnableUserData=true`).

## Quality profiles (Recyclarr, `config/recyclarr/recyclarr.yml`)
- Sonarr and Radarr each have exactly two: `Standard` and `[Anime] Standard` (TRaSH WEB-1080p / HD Bluray + WEB / [Anime] Remux-1080p custom formats and scores, qualities overridden). Stock profiles were deleted.
- Never below 720p; 2160p > 1080p > 720p, so a search grabs the best available. Upgrades stop at 1080p (disk); set `until_quality: 2160p` for 4K upgrades. No 4K remuxes; DV without HDR fallback scored -10000. Anime profiles also score Spanish/Portuguese-dub-only releases -10000 (`block-dubs-anime.py`; Recyclarr leaves that score alone via `reset_unmatched_scores.except`).
- After editing the YAML: `docker compose restart recyclarr` (the v9 server reads the config at start), then `docker compose exec recyclarr recyclarr sync --preview`, then without `--preview`.

## Subtitles (Bazarr)
- One rule only: anime (Sonarr/Radarr tag `anime`) gets Japanese + English subtitles; everything else gets English. `python3 -I scripts/configure-bazarr.py` (idempotent) sets the two language profiles (`English`; `Anime (Japanese + English)` linked to the tag), English as default for series and movies, connects Sonarr and Radarr, assigns the profiles to existing titles and starts a search.
- Providers: Jimaku (Japanese anime subtitles; API key set in the Bazarr UI), Gestdown, TVsubtitles, Podnapisi, YIFY Subtitles, and embedded subtitles (an English track inside the file counts).
- UI: `BIND_ADDR:6767`. Bazarr has no login set: set one under Settings -> General -> Security if you want it.
- Sonarr/Radarr do not import subtitle files that come with releases (Import Extra Files off); Bazarr is the only source.

## Torrents (qBittorrent)
- Categories `sonarr`, `radarr`, `lidarr`: a torrent is removed with its files when it reaches ratio 2.00 or 30 days of seeding, whichever comes first. The library copy stays (imports are hardlinks), so this only frees the extra copy.
- Torrents without those categories (added by hand) only stop at ratio 2.00 and are never deleted.
- Tag `keep` (plus per-torrent limits set to unlimited) marks torrents to keep that are not part of the media library, e.g. the Sims 4 repack.
- Rules live in `scripts/configure-qbittorrent.py` (idempotent). To exempt a torrent: tag it `keep` and re-run the script (it removes the limits of every `keep` torrent).

## Music (Lidarr)
- `https://lidarr.home.luchetti.dev` (or `BIND_ADDR:8686`). On first visit Lidarr asks you to set its login (Forms).
- `python3 -I scripts/configure-lidarr.py` (idempotent) sets: quality profile `Lossless + 320` (FLAC preferred, MP3/AAC 320 or V0 accepted, upgrades stop at lossless), metadata profile `Albums + EPs` (official studio albums and EPs), root folder `/data/media/music` (new artists: monitor existing albums only, no new releases), qBittorrent client with category `lidarr` -> `/data/torrents/lidarr` (reuses the login stored in Sonarr), hardlinks + track renaming, and the Lidarr app in Prowlarr (indexer sync).
- Existing albums were matched in place (folders like `Artist - Album` were not moved or renamed). Only albums complete on disk are monitored; nothing else is wanted. Soundtracks Lidarr could not match stay unmanaged but still play in Jellyfin.
- Requests: through Claude (`search_music` -> `request_album`, one album at a time, never a whole discography) or the Lidarr UI. Seerr has no music. A requested album's artist is monitored with new releases off, so only that album is wanted. Search understands renamed artists ("Kanye West Graduation" finds Ye's album). Lidarr itself searches indexers with the current MusicBrainz name, which finds nothing for renamed artists (releases still say "Kanye West"); for artists listed as "formerly X", `request_album` also searches Prowlarr under the former name and pushes the best FLAC (else 320/V0) release to Lidarr for that album.

## Private HTTPS names (Caddy, tailnet only)
- `https://{jellyfin,seerr,sonarr,radarr,lidarr,prowlarr,qbit}.home.luchetti.dev` -> DNS A records (Cloudflare, DNS-only) point at the server's Tailscale IP (`TS_IP`), so only tailnet devices connect.
- Caddy (`caddy/`) listens on `${TS_IP}:443`, gets Let's Encrypt certs via Cloudflare DNS-01 using `CF_DNS_TOKEN` (Zone DNS Edit on luchetti.dev only). Certs live in the `media_caddy_data` volume.
- The previous `tailscale serve` rule on 443 (-> 127.0.0.1:18789) was moved to port 8444: `https://arch-temk2.taild0b9e4.ts.net:8444`.
- Add a service: add a DNS A record `<name>.home.luchetti.dev` -> TS_IP and a block in `caddy/Caddyfile`, then `docker compose restart caddy`.
- Rotate the DNS token: create a new one, update `.env`, `docker compose up -d caddy`, delete the old token in Cloudflare.

## UI-only steps still open
- Seerr: notifications (optional).
- Prowlarr: tag indexers that need Cloudflare solving with `flaresolverr`.
- (done) qBittorrent: categories `sonarr`, `radarr`, `lidarr` save to `/data/torrents/<category>`, AutoTMM on.

## Claude connector (media-mcp) — public, only for Claude
- URL: `https://media-mcp.luchetti.dev/mcp` (Claude: Settings -> Connectors -> Add custom connector; Claude Code: `claude mcp add --transport http media https://media-mcp.luchetti.dev/mcp`).
- Path: Cloudflare tunnel `media` (remotely managed, only route `media-mcp.luchetti.dev -> http://media-mcp:8787`) -> `cloudflared` container (`CLOUDFLARE_TUNNEL_TOKEN`). The donguri tunnel is separate.
- Firewall: zone luchetti.dev, custom rule "media-mcp access control" blocks everything on that host except Anthropic's outbound ranges (160.79.104.0/21, 153.61.208.0/20, see platform.claude.com/docs/en/api/ip-addresses), the home IP, and `/authorize` + `/login` (browser sign-in). If Claude Code on this machine gets 403 the home IP changed: update the rule.
- Sign-in: passphrase (argon2id hash in `.env` as `MCP_PASSPHRASE_HASH`), 5 failures -> 15 min lockout. Tokens: access 1 h, refresh 30 days (rotating).
- Change passphrase: `cd media-mcp && bun run hash-passphrase`, then `docker compose up -d media-mcp`.
- Sign out every device now: `docker compose exec media-mcp bun run scripts/revoke-tokens.ts` (or stop `cloudflared` to cut access entirely).
- Tools: `search_media`, `request_media`, `get_status`, `get_queue` (Sonarr + Radarr + Lidarr), `recently_added`, `now_playing`, `retry_search`, `why_stuck` (queue warnings, failed grabs, release dates, live indexer search; nothing is grabbed), `search_music`, `request_album`, `next_up`, `mark_watched` (Jellyfin play state of `JELLYFIN_USER`, default the first admin), `server_stats`, `disk_usage` (both from homestats).
- Writes are limited to: requests (Seerr / Lidarr), a search command (`retry_search`), and play state (`mark_watched`). Nothing can be deleted.
- Daily request limit: `MCP_DAILY_REQUEST_LIMIT` (default 10), shared by `request_media` and `request_album`. Audit of every tool call: table `audit` in `${APPDATA}/media-mcp/media-mcp.db` (kept 90 days).
- Code + tests: `cd media-mcp && bun test` (mocked fixtures); rebuild with `docker compose build media-mcp && docker compose up -d media-mcp`.

## Stats, weekly email and alerts (homestats)
- `homestats/` (Bun, no runtime deps). Every minute: host CPU/RAM/load/CPU temp, GPU (nvidia-smi), disk, mains/battery, each container's state, health, CPU, RAM, network (through `socket-proxy`: GET /containers only, on the internal `dockerapi` network), and Jellyfin streams (direct play vs GPU/CPU transcode). Hourly: library additions (Jellyfin), Seerr requests, folder sizes (`torrents-only` = torrent files not hardlinked into the library).
- Storage: `${APPDATA}/homestats/homestats.db`. Minute samples 30 days, hourly rollups and plays 400 days, events/additions/requests kept.
- Weekly report: Monday 08:00 (`REPORT_WEEKDAY`/`REPORT_HOUR`), previous Monday–Sunday, sent via Resend from `REPORT_FROM` to `REPORT_TO`. If the server is off at that time, it is sent on the next start.
- Alerts (one mail, then one on recovery; max one per service per hour): service unhealthy/stopped 10+ min (`ALERT_DOWN_MINUTES`), disk under 10% free (`ALERT_DISK_FREE_PCT`), on battery 2+ min, server was offline 10+ min (sent when it is back).
- On demand: ask Claude (`server_stats` with a date or range, `disk_usage`), or `docker compose exec homestats bun run src/cli.ts --date 2026-12-01` (`--from/--to`, `--last-week`, `--json`, `--send` to email it, `--test-alert`).
- Code + tests: `cd homestats && bun test`; rebuild with `docker compose build homestats && docker compose up -d homestats`.
- Resend: `RESEND_API_KEY` (sending access); luchetti.dev is verified in Resend (DKIM `resend._domainkey`, MX/SPF on `send.`).

## GPU transcoding
- Jellyfin gets the RTX 3050 through CDI (`devices: nvidia.com/gpu=all`, nvidia-container-toolkit generates `/var/run/cdi/nvidia.yaml`); no Docker runtime config. Jellyfin: Playback -> Transcoding = NVENC, HW decode h264/hevc/mpeg2/vc1/vp8/vp9/av1, tone mapping on.
- After an NVIDIA driver update, if Jellyfin fails to start: `sudo nvidia-ctk cdi generate --output=/var/run/cdi/nvidia.yaml` (or reboot).
- Check: `docker exec jellyfin nvidia-smi`; during a transcode `nvidia-smi` lists `jellyfin-ffmpeg`. homestats gets the same device for GPU stats only.
- Jellyfin's container hostname is `bebop-node`, matching its ServerName (what the apps show).

## Known quirks
- Jellyfin keeps items whose files vanished when a library folder is completely empty (it assumes an unmounted drive). Delete such leftovers in the Jellyfin UI.
- Recyclarr v9 keeps its config loaded: a YAML change does nothing until `docker compose restart recyclarr` (a sync then reports "changes: none").

## Upgrades
- Done 2026-12-02: Sonarr 4.0.20, Prowlarr 3.1.0, Radarr 7.0.3, Jellyfin 10.10.3 -> 10.10.7 -> 12.4 (data, watch history and resume points verified after each).
- Jellyfin 12.4: AniDB 13 / AniList 15 reinstalled from the stable repo. qBittorrent 5.3.1, Recyclarr 9.0.0.
- Added 2026-12-02: Lidarr 3.1.6, homestats 0.1.0 + socket-proxy 3.4.9, media-mcp 0.2.0.
- Policy: latest versions, no lasting backups; a temporary copy during an upgrade is removed once verified.
- Future Jellyfin majors: read the release notes for plugin removal and required rescans first.
