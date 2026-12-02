# RUNBOOK

## Operate
- Start/refresh: `docker compose up -d` (from this folder). Optional subtitles: `--profile subtitles`.
- Update an app: change its pinned tag in `compose.yaml`, `docker compose pull <svc> && docker compose up -d <svc>`. Bump one at a time; DB migrations are one-way.
- Recyclarr sync now: `docker compose run --rm recyclarr sync` (v8: guide-backed `trash_id` profiles, see config/recyclarr/recyclarr.yml).
- Re-link Seerr to Sonarr/Radarr (idempotent): `python3 -I scripts/configure-seerr.py`.

## Private HTTPS names (Caddy, tailnet only)
- `https://{jellyfin,seerr,sonarr,radarr,prowlarr,qbit}.home.luchetti.dev` -> DNS A records (Cloudflare, DNS-only) point at the server's Tailscale IP (`TS_IP`), so only tailnet devices connect.
- Caddy (`caddy/`) listens on `${TS_IP}:443`, gets Let's Encrypt certs via Cloudflare DNS-01 using `CF_DNS_TOKEN` (Zone DNS Edit on luchetti.dev only). Certs live in the `media_caddy_data` volume.
- The previous `tailscale serve` rule on 443 (-> 127.0.0.1:18789) was moved to port 8444: `https://arch-temk2.taild0b9e4.ts.net:8444`.
- Add a service: add a DNS A record `<name>.home.luchetti.dev` -> TS_IP and a block in `caddy/Caddyfile`, then `docker compose restart caddy`.
- Rotate the DNS token: create a new one, update `.env`, `docker compose up -d caddy`, delete the old token in Cloudflare.

## UI-only steps still open
- Prowlarr: Settings -> General -> Authentication = Forms (currently Basic).
- Seerr: Settings -> Jellyfin -> sync libraries and enable "Anime Movies"; set notifications.
- Prowlarr: tag indexers that need Cloudflare solving with `flaresolverr`.
- Sonarr/Radarr: Media Management naming per TRaSH (Recyclarr naming sync not configured yet).
- qBittorrent: category save paths set in categories.json, AutoTMM on.

## Pending upgrades (deliberately not done at cutover)
Sonarr 4.0.15 -> 4.0.20 (CVE-2026-30975 fix), Radarr 5.16 -> 7.0.x, Prowlarr 1.28 -> 3.1.x, Jellyfin 10.10.3 -> current.
