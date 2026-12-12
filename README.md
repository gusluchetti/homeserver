# home server

Docker Compose stacks for my home server. Three of them: a media stack built around Jellyfin and the
*arr apps, an [ArchiSteamFarm](https://github.com/JustArchiNET/ArchiSteamFarm)
instance for Steam card idling, and monitoring for the machines on my tailnet.

## layout

| path | what's in it |
| --- | --- |
| `media-stack/` | the services in `compose.yaml`, plus three small apps of my own: `media-mcp`, an MCP server that lets an AI assistant find, request and pick releases; `homestats`, which collects metrics and sends a weekly email and alerts; and `digest`, a twice-weekly email of headlines from Miniflux |
| `asf/` | ArchiSteamFarm |
| `monitoring/` | Grafana, VictoriaMetrics and VictoriaLogs; its own Compose project, reached through the media stack's Caddy |
| `firewall/` | nftables rules for the machine itself (not for ports Docker publishes); `sudo firewall/install.sh` |
| `sites/` | Caddy site files of other projects on the machine, one each, imported by the media stack's Caddy |
| `backups/` | a nightly copy of the droplet's database backups, pulled with a key that can only read them; set-up steps are at the top of `pull-droplet.sh` |

## running

Each stack has a `.env.example`. Copy it to `.env` and fill it in. For ASF, also copy `asf/config.example/`
to `asf/config/` and see the
[ASF configuration guide](https://github.com/JustArchiNET/ArchiSteamFarm/wiki/Configuration).

```bash
cd media-stack && docker compose up -d
docker compose -f asf/docker-compose.yaml up -d
docker compose -f monitoring/compose.yaml up -d
```

`DATA_ROOT` has to be one filesystem: media and torrents share it, so imports are hardlinks and take no
extra space. For an NVIDIA GPU, install `nvidia-container-toolkit` and uncomment `COMPOSE_FILE` in `.env`.

Settings that compose can't hold are set by the scripts in `media-stack/scripts/`. Each one starts with a
description of what it sets up, and all of them are safe to run again: `python3 -I scripts/<name>.py`.

## outside this repo

- DNS: one wildcard record, `*.HOME_DOMAIN`, points at the server's Tailscale IP, so only devices on my
  tailnet can open the web UIs and a new name needs only a site file.
- The MCP server is the only public service. It goes through a Cloudflare tunnel and needs a
  passphrase to sign in.
- The router forwards two ports: `TORRENT_PORT` for qBittorrent and `SLSK_PORT` for Soulseek.

## checks

```bash
cd media-stack && bun run setup && bun run check
```

This lints, type-checks and tests the three apps, and tests the rules of the stack itself
(`media-stack/test/stack.test.ts`).

## todos

- [ ] 4-bay JBOD enclosure for media, set up as a pool that can grow one drive at a time with mixed sizes and light redundancy:
  - mergerfs pools the data drives into one mount, so each drive keeps a plain filesystem and can be added or pulled anytime
  - SnapRAID with one parity drive (the biggest one) survives one dead drive; a nightly `snapraid sync` + weekly scrub fits media that mostly gets added, rarely changed
  - keep hardlinks working: torrents and library must land on the same drive, so use mergerfs `category.create=epmfs` with `/data` as the top folder on each drive
  - alternative with less tooling: btrfs `raid1` across the drives (mixed sizes, add drives live, but only half the raw space is usable)
  - enclosure in JBOD mode, not its hardware RAID; check `smartctl` passthrough works over USB and add the drives to the homestats health checks
