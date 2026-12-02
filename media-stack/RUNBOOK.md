# RUNBOOK

## Operate
- Start/refresh: `docker compose up -d` (from this folder). Optional subtitles: `--profile subtitles`.
- Update an app: change its pinned tag in `compose.yaml`, `docker compose pull <svc> && docker compose up -d <svc>`. Bump one at a time; DB migrations are one-way.
- Recyclarr sync now: `docker compose run --rm recyclarr sync` (v8: guide-backed `trash_id` profiles, see config/recyclarr/recyclarr.yml).
- Re-link Seerr to Sonarr/Radarr (idempotent): `python3 -I scripts/configure-seerr.py`.

## UI-only steps still open
- Prowlarr: Settings -> General -> Authentication = Forms (currently Basic).
- Seerr: Settings -> Jellyfin -> sync libraries and enable "Anime Movies"; set notifications.
- Prowlarr: tag indexers that need Cloudflare solving with `flaresolverr`.
- Sonarr/Radarr: Media Management naming per TRaSH (Recyclarr naming sync not configured yet).
- qBittorrent: category save paths set in categories.json, AutoTMM on.

## Pending upgrades (deliberately not done at cutover)
Sonarr 4.0.15 -> 4.0.20 (CVE-2026-30975 fix), Radarr 5.16 -> 7.0.x, Prowlarr 1.28 -> 3.1.x, Jellyfin 10.10.3 -> current.
