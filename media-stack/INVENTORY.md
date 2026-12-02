# INVENTORY — Phase 0 (read-only), 2026-12-02

No secrets recorded here. Nothing on the host was modified.

> Historical snapshot from before the stack was rebuilt; it is not kept up to date. Current state: `compose.yaml` and `RUNBOOK.md`.

## Flags (top of list)

1. **Jellyfin 10.10.3 is old** and runs as root with `latest`-style untagged image; hardware acceleration is `none` despite an RTX 3050 + AMD Vega iGPU.
2. **Sonarr 4.0.15.2941 < 4.0.16.2944** (CVE-2026-30975, auth bypass). Not exploitable as configured: `AuthenticationRequired=Enabled` (the CVE only affects "Disabled for Local Addresses"). Still needs a bump.
3. **Prowlarr uses `Basic` auth** (Sonarr/Radarr use Forms). Target is Forms. Radarr 5.16.3 and Prowlarr 1.28.2 are also far behind current.
4. **All UIs bind `0.0.0.0`** (and `[::]`) on the host. LAN exposure depends on the host firewall (not checked). No *arr is on the tunnel.
5. **Huntarr: not found** (no container, image, or config). No Jackett / Overseerr / Jellyseerr / Seerr / Recyclarr / FlareSolverr either.
6. **cloudflared is not running** and there is no systemd unit. A local `~/.cloudflared/config.yml` exists with one ingress: `dev.donguri.app -> localhost:3000` (donguri project). **Jellyfin is not on the tunnel today**, contrary to the handoff's "keep whatever exists".
7. Images are untagged / `:latest` everywhere; qBittorrent compose is the only one with an explicit `:latest`.

## Compose projects (docker compose ls)

| Project | File | State |
|---|---|---|
| lab | `homeserver/groups/docker-compose.lab.yaml` | running (jellyfin, qbittorrent, sonarr, radarr, prowlarr, bazarr) |
| asf | `homeserver/asf/docker-compose.yaml` | exited (unrelated) |
| watch-webpage | `homeserver/watch-webpage/compose.yaml` | exited (unrelated, untracked) |
| donguri | `~/Github/donguri/docker-compose.yml` | exited (unrelated; uses the tunnel) |

Also: `groups/docker-compose.gaming.yaml` (Minecraft; unrelated). Stray stopped containers: `page-watcher`, `asf`, `donguri-db-1`. Nextcloud is gone from compose but `/home/lab/appdata/nextcloud` (1.2G), `transmission`, `cs2`, `vintagestory`, `teamspeak` data dirs remain (not touched by this project).

## Apps (all in project `lab`, network `lab_default`, PUID/PGID 1000, TZ America/Sao_Paulo)

| App | Version | Config (host → container) | Data mounts | Port |
|---|---|---|---|---|
| Jellyfin | 10.10.3 | `/home/lab/appdata/jellyfin/{config,cache}` → `/config`, `/cache` | `/home/lab/data/media` → `/media` (**rw**) | 8096 |
| Sonarr | 4.0.15.2941 | `/home/lab/appdata/sonarr` → `/config` | `/home/lab/data` → `/data` | 8989 |
| Radarr | 5.16.3.9541 | `/home/lab/appdata/radarr` → `/config` | `/home/lab/data` → `/data` | 7878 |
| Prowlarr | 1.28.2.4885 | `/home/lab/appdata/prowlarr` → `/config` | — | 9696 |
| qBittorrent | 5.0.3 | `/home/lab/appdata/qbittorrent` → `/config` | `/home/lab/data` → `/data` | WebUI **8081**, 6881 tcp/udp |
| Bazarr | 1.5.0 | `/home/lab/appdata/bazarr` → `/config` | `/home/lab/data` → `/data` | 6767 |

- qBittorrent: default save path already `/data/torrents`; temp path disabled; WebUI bound `*`. (Stale `/downloads/` entries are the unused image defaults.) Categories file exists, contents not yet reviewed.
- Jellyfin: no user in the container (runs root, so files under `data/` are root-owned), no GPU devices passed, env has `NVIDIA_VISIBLE_DEVICES=all` from the image but runtime is runc.
- (Snapshot from before the stack was built; current layout is in RUNBOOK "Library layout".) Jellyfin libraries (container paths): Anime `/media/anime`, Movies `/media/movies`, Music `/media/music`, TV Shows `/media/tv`. There is **no anime-movies library**. Plugins: AniDB 9.0.0.0, AniList 10.0.0.0. Remote access enabled; wizard complete. Users/watch history are in `config/data/jellyfin.db`/`library.db` (not read; need a backup before any change).

## Storage

- `/home` is btrfs on `nvme0n1p3` (429G, **152G free**, 65% used). `/home/lab/data/media` (139G) and `/home/lab/data/torrents` (42G) are on the **same filesystem** → hardlinks work. Hardlinks on btrfs are fine; no reflink concerns.
- Layout today: `data/media/{anime,movies,music,tv}`, `data/torrents/` is flat (no `sonarr/` `radarr/` category folders yet; it holds loose torrent folders, some unrelated such as a game repack).
- Ownership: everything `temakii:temakii` (uid/gid 1000). `appdata` is `drwxrwxrwx`.
- Not on a separate data disk: the whole server is one 429G NVMe `/home`. Media + torrents will share space with everything else.
- `/home/lab/appdata/teamspeak/files` is unreadable by my user (permission denied); irrelevant here.

## GPU

- NVIDIA GA107M (RTX 3050 Mobile) at 01:00.0 **and** AMD Cezanne Vega iGPU at 05:00.0 (hybrid laptop).
- `/dev/dri`: `card0`, `card1`, `renderD128`, `renderD129` (renderD* are 0666). Groups: `render` = 989, `video` = 985.
- Jellyfin currently: `HardwareAccelerationType=none`, `VaapiDevice=/dev/dri/renderD128`, hardware encoding flag on but inactive.
- Which renderD is which GPU, and whether `nvidia-container-toolkit` is installed, is not yet checked.

## Tunnel

- Binary `/usr/bin/cloudflared`; locally managed (credentials JSON + `config.yml`), not running now. One hostname (`dev.donguri.app`). No Terraform on the host. Cloudflare zone/domain for `media-mcp.<domain>` and dashboard/API access are unknown.

## Not found / not applicable

Huntarr, Jackett, Overseerr/Jellyseerr/Seerr, Recyclarr/Configarr, FlareSolverr, gluetun.
