# home server

Docker Compose stacks for my home server: a media stack (Jellyfin + *arr + Seerr, with a Claude
connector and weekly stats email) and an
[ArchiSteamFarm](https://github.com/JustArchiNET/ArchiSteamFarm) instance.

## layout

| path | what's in it |
| --- | --- |
| `media-stack/` | media stack (compose project `media`): Jellyfin, Seerr, Sonarr, Radarr, Lidarr, slskd + Soularr (Soulseek for music), Prowlarr, FlareSolverr, qBittorrent, Bazarr, Recyclarr, Caddy, cloudflared, `media-mcp` (Claude connector), `homestats` (metrics, weekly email, alerts) + `socket-proxy` (read-only Docker API for homestats) |
| `asf/` | ArchiSteamFarm (card idling) |

## running

Each stack is started on its own:

```bash
cd media-stack && docker compose up -d
docker compose -f asf/docker-compose.yaml up -d
```

The media stack keeps config under `/home/lab/appdata` and media + torrents under `/home/lab/data`
(one filesystem, so imports are hardlinks). Music lives in `media/music/<Artist>/<Album> (<Year>)/`. The apps run as UID/GID 1000 (Jellyfin still runs as root because its
existing files are root-owned), and the NVIDIA GPU is passed to Jellyfin and homestats through CDI
(`nvidia-container-toolkit`).

### app setup

App settings that aren't in compose live in idempotent scripts under `media-stack/scripts/`
(`python3 -I scripts/<name>.py`; they read keys from `.env` and print no secrets):

| script | sets up |
| --- | --- |
| `configure-anime-tags.py` | `anime` tag applied automatically in Sonarr/Radarr (anime stays in `tv`/`movies`) |
| `block-dubs-anime.py` | blocks Spanish/Portuguese dub-only anime releases |
| `configure-seerr.py` | Seerr's Sonarr/Radarr servers and anime routing |
| `configure-lidarr.py` | Lidarr: FLAC with MP3 320 fallback, albums + EPs, qBittorrent, Prowlarr |
| `configure-qbittorrent.py` | seeding: *arr torrents removed at ratio 2.00 or 30 days (library copies are hardlinks); tag `keep` = never |
| `configure-bazarr.py` | subtitles: anime gets Japanese + English, everything else English |
| `configure-jellyfin-refresh.py` | Sonarr/Radarr refresh Jellyfin after every import (music: Jellyfin's realtime monitor) |
| `configure-soulseek.py` | Soularr: Lidarr's wanted albums searched on Soulseek, same FLAC/320 rule |
| `configure-jellyfin-lyrics.py` | lyrics for all music (LrcLib plugin, saved as `.lrc` next to tracks, daily) |

## access

| what | how |
| --- | --- |
| Web UIs | `https://{jellyfin,seerr,sonarr,radarr,lidarr,prowlarr,qbit}.home.luchetti.dev`: Caddy on the Tailscale IP, so tailnet devices only |
| Claude connector | `https://media-mcp.luchetti.dev/mcp` through a Cloudflare tunnel, passphrase OAuth, WAF allowlist |
| Torrenting / Soulseek | `TORRENT_PORT` (6881); `SLSK_PORT` (50300), TCP, forwarded on the router |

The admin UIs also listen on the server's LAN IP (`BIND_ADDR`) for direct access at home; slskd (`:5030`) only there.

## secrets

Secrets live in a `.env` next to each compose file (gitignored, `chmod 600`).
`media-stack/.env.example` lists every variable the media stack needs. ASF reads `ASF_STEAM_PASSWD`
(Steam password, through `PasswordFormat: 3`) from `asf/.env`.

### ASF config

The real ASF configs are gitignored because they contain your Steam login and SteamID. Copy the examples:

```bash
cp -r asf/config.example asf/config
```

Then set `SteamOwnerID` in `ASF.json`, and rename `mybot.json` to your bot's name with your Steam
login inside it.

## todos
- [ ] NAS-like control for files
- [ ] game streaming from office to living room (wired steam remote play should work?)
