# home server

Docker Compose stacks for my home server: a media stack (Jellyfin + *arr + Seerr, with a Claude
connector and weekly stats email) and an
[ArchiSteamFarm](https://github.com/JustArchiNET/ArchiSteamFarm) instance.

## layout

| path | what's in it |
| --- | --- |
| `media-stack/` | media stack (compose project `media`): Jellyfin, Seerr, Sonarr, Radarr, Lidarr, Prowlarr, FlareSolverr, qBittorrent, Bazarr (optional), Recyclarr, Caddy, cloudflared, `media-mcp` (Claude connector), `homestats` (metrics, weekly email, alerts) + `socket-proxy` (read-only Docker API for homestats) |
| `asf/` | ArchiSteamFarm (card idling) |

Day-to-day operation of the media stack (updates, library layout, quality profiles, connector, stats,
GPU transcoding) is in [`media-stack/RUNBOOK.md`](media-stack/RUNBOOK.md).

## running

Each stack is started on its own:

```bash
cd media-stack && docker compose up -d            # add --profile subtitles for Bazarr
docker compose -f asf/docker-compose.yaml up -d
```

The media stack keeps config under `/home/lab/appdata` and media + torrents under `/home/lab/data`
(one filesystem, so imports are hardlinks). The apps run as UID/GID 1000 (Jellyfin still runs as root because its
existing files are root-owned), and the NVIDIA GPU is passed to Jellyfin and homestats through CDI
(`nvidia-container-toolkit`).

## access

| what | how |
| --- | --- |
| Web UIs | `https://{jellyfin,seerr,sonarr,radarr,lidarr,prowlarr,qbit}.home.luchetti.dev`: Caddy on the Tailscale IP, so tailnet devices only |
| Claude connector | `https://media-mcp.luchetti.dev/mcp` through a Cloudflare tunnel, passphrase OAuth, WAF allowlist |
| Torrenting | port `TORRENT_PORT` (6881) |

The admin UIs also listen on the server's LAN IP (`BIND_ADDR`) for direct access at home.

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
