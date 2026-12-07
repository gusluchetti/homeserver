# home server

Docker Compose stacks for my home server. There are two: a media stack built around Jellyfin and the
*arr apps, and an [ArchiSteamFarm](https://github.com/JustArchiNET/ArchiSteamFarm)
instance for Steam card idling.

## layout

| path | what's in it |
| --- | --- |
| `media-stack/` | Jellyfin, Sonarr, Radarr, Lidarr, Prowlarr, qBittorrent, Bazarr, Recyclarr, slskd and Soularr for Soulseek, Miniflux for RSS, Kavita for ebooks, Samba for a file share, Caddy, cloudflared, plus three small apps of my own: `media-mcp`, a Claude connector for finding, requesting and picking releases; `homestats`, which collects metrics and sends a weekly email and alerts; and `digest`, a twice-weekly email of headlines from Miniflux |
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
| `configure-lidarr.py` | Lidarr: FLAC, or MP3 320 when there's no FLAC; albums and EPs; qBittorrent and Prowlarr |
| `configure-qbittorrent.py` | stops seeding at ratio 2 or after 30 days; torrents tagged `keep` seed forever; global download limit from `QBIT_DOWNLOAD_LIMIT_MBS` |
| `configure-bazarr.py` | subtitles: Japanese and English for anime, English for everything else |
| `configure-jellyfin-refresh.py` | Sonarr and Radarr tell Jellyfin to rescan after each import |
| `configure-soulseek.py` | Soularr looks for Lidarr's missing albums on Soulseek, with the same quality rule |
| `configure-jellyfin-lyrics.py` | downloads lyrics for all music as `.lrc` files next to the tracks |
| `configure-jellyfin-introskipper.py` | installs Intro Skipper: "Skip Intro" / "Skip Credits" buttons on every series, found from the audio of each season |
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

### checks

The three TypeScript apps (`media-mcp`, `homestats`, `digest`) share one strict lint config, `media-stack/.oxlintrc.json`
(Oxlint with type-aware rules: no `any`, no non-null `!`, exhaustive switches, limits on complexity, function and file
size). Lint, type check and tests for all three:

```bash
cd media-stack && bun install && bun run check
```

## secrets

Each stack has a `.env.example`. Copy it to `.env` and fill it in. For ASF, copy `asf/config.example/`
to `asf/config/` and see the
[ASF configuration guide](https://github.com/JustArchiNET/ArchiSteamFarm/wiki/Configuration).

## todos

- [ ] 4-bay JBOD enclosure for media, set up as a pool that can grow one drive at a time with mixed sizes and light redundancy:
  - mergerfs pools the data drives into one mount, so each drive keeps a plain filesystem and can be added or pulled anytime
  - SnapRAID with one parity drive (the biggest one) survives one dead drive; a nightly `snapraid sync` + weekly scrub fits media that mostly gets added, rarely changed
  - keep hardlinks working: torrents and library must land on the same drive, so use mergerfs `category.create=epmfs` with `/data` as the top folder on each drive
  - alternative with less tooling: btrfs `raid1` across the drives (mixed sizes, add drives live, but only half the raw space is usable)
  - enclosure in JBOD mode, not its hardware RAID; check `smartctl` passthrough works over USB and add the drives to the homestats health checks
