# home server

Docker Compose stacks for my home server. There are two: a media stack built around Jellyfin, the
*arr apps and Seerr, and an [ArchiSteamFarm](https://github.com/JustArchiNET/ArchiSteamFarm)
instance for Steam card idling.

## layout

| path | what's in it |
| --- | --- |
| `media-stack/` | Jellyfin, Seerr, Sonarr, Radarr, Lidarr, Prowlarr, FlareSolverr, qBittorrent, Bazarr, Recyclarr, slskd and Soularr for Soulseek, Miniflux for RSS, Kavita for ebooks, Samba for a file share, Caddy, cloudflared, plus three small apps of my own: `media-mcp`, a Claude connector; `homestats`, which collects metrics and sends a weekly email and alerts; and `digest`, a twice-weekly email of headlines from Miniflux |
| `asf/` | ArchiSteamFarm |

## running

Each stack starts on its own:

```bash
cd media-stack && docker compose up -d
docker compose -f asf/docker-compose.yaml up -d
```

The media stack keeps app config in `APPDATA` and media and torrents in `DATA_ROOT`. Both media and
torrents sit on one filesystem, so imports are hardlinks and take no extra space. The apps run as
UID/GID 1000, except Jellyfin, which still runs as root because its old files are root-owned. An NVIDIA GPU is
optional. If you have one, install `nvidia-container-toolkit` and uncomment `COMPOSE_FILE` in `.env`,
so Jellyfin can use it for transcoding.

### app setup

Settings that compose can't hold are set by scripts in `media-stack/scripts/`. You can run any of them
again safely with `python3 -I scripts/<name>.py`. They read keys from `.env` and never print them.

| script | what it sets up |
| --- | --- |
| `configure-anime-tags.py` | tags anime in Sonarr and Radarr automatically; anime stays in the `tv` and `movies` folders |
| `block-dubs-anime.py` | blocks anime releases that only have a Spanish or Portuguese dub |
| `configure-seerr.py` | connects Seerr to Sonarr and Radarr and sends anime to the anime profile |
| `configure-lidarr.py` | Lidarr: FLAC, or MP3 320 when there's no FLAC; albums and EPs; qBittorrent and Prowlarr |
| `configure-qbittorrent.py` | stops seeding at ratio 2 or after 30 days; torrents tagged `keep` seed forever |
| `configure-bazarr.py` | subtitles: Japanese and English for anime, English for everything else |
| `configure-jellyfin-refresh.py` | Sonarr and Radarr tell Jellyfin to rescan after each import |
| `configure-soulseek.py` | Soularr looks for Lidarr's missing albums on Soulseek, with the same quality rule |
| `configure-jellyfin-lyrics.py` | downloads lyrics for all music as `.lrc` files next to the tracks |
| `configure-miniflux.py` | Miniflux: passwords, the digest's API key, and the feeds in `config/miniflux/feeds.txt` |

## access

The web UIs are served by Caddy at `<app>.HOME_DOMAIN`. Their DNS records point at the server's
Tailscale IP, so only devices on my tailnet can open them. On the home network they're also on the
server's LAN IP (`BIND_ADDR`).

The Claude connector is the only public service. It goes through a Cloudflare tunnel and needs a
passphrase to sign in.

The file share (`SHARE_ROOT`, over SMB) listens on the Tailscale IP only. Windows can map it as a network
drive and the iPhone Files app can connect to it.

Two ports are forwarded on the router: `TORRENT_PORT` for qBittorrent and `SLSK_PORT` for Soulseek.

## secrets

Each stack has a `.env.example`. Copy it to `.env` and fill it in. For ASF, copy `asf/config.example/`
to `asf/config/` and see the
[ASF configuration guide](https://github.com/JustArchiNET/ArchiSteamFarm/wiki/Configuration).

## todos
- [ ] NAS-like control for files
- [ ] game streaming from office to living room (wired steam remote play should work?)
