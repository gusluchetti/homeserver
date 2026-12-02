#!/usr/bin/env python3
"""Idempotent: writes Soularr's config (appdata/soularr/config.ini) from .env, so Soularr feeds Lidarr's wanted
albums to Soulseek (slskd) with the same quality rule as Lidarr: FLAC first, else MP3 320, nothing lower.
Restarts soularr when the config changed. Prints no secrets. Run: python3 -I scripts/configure-soulseek.py"""
import os, subprocess

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
env = dict(l.strip().split("=", 1) for l in open(f"{ROOT}/.env") if "=" in l and not l.startswith("#"))
env = {k: v.split("#")[0].strip() for k, v in env.items()}
for d in ("soulseek/downloads", "soulseek/incomplete"):
    os.makedirs(f"{env['DATA_ROOT']}/{d}", exist_ok=True)
os.makedirs(f"{env['APPDATA']}/soularr", exist_ok=True)

CONFIG = f"""[Lidarr]
api_key = {env['LIDARR_API_KEY']}
host_url = http://lidarr:8686
# slskd's download folder as Lidarr sees it
download_dir = /data/soulseek/downloads
disable_sync = False

[Slskd]
api_key = {env['SLSKD_API_KEY']}
host_url = http://slskd:5030
url_base = /
# slskd's download folder as Soularr sees it
download_dir = /downloads
delete_searches = True
stalled_timeout = 3600
remote_queue_timeout = 300

[Release Settings]
use_selected_lidarr_release = True
use_most_common_tracknum = True
allow_multi_disc = True
accepted_countries = Europe,Japan,United Kingdom,United States,[Worldwide],Australia,Canada,Brazil
skip_region_check = False
accepted_formats = CD,Digital Media,Vinyl

[Search Settings]
search_timeout = 5000
maximum_peer_queue = 50
minimum_peer_upload_speed = 0
minimum_filename_match_ratio = 0.8
minimum_search_interval = 5
# don't hammer the network for albums nobody has: retry a failed album after 12 h
search_retry_wait_hours = 12
# same rule as Lidarr's "Lossless + 320" profile
allowed_filetypes = flac 24/192,flac 24/96,flac 24/48,flac 16/44.1,flac,mp3 320
ignored_users =
album_prepend_artist = False
search_type = incrementing_page
number_of_albums_to_grab = 10
title_blacklist =
search_blacklist =
# missing albums and albums below the FLAC cutoff
search_source = all
failed_import_denylist = True
ignore_failed_users = True
failed_user_ignore_hours = 168

[Download Settings]
download_filtering = True
use_extension_whitelist = False
extensions_whitelist = lrc,nfo,txt
rename_download_folders = True

[Logging]
level = INFO
format = [%(levelname)s|%(module)s|L%(lineno)d] %(asctime)s: %(message)s
datefmt = %Y-%m-%dT%H:%M:%S%z
log_to_file = False
"""

path = f"{env['APPDATA']}/soularr/config.ini"
old = open(path).read() if os.path.exists(path) else None
if old != CONFIG:
    with open(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as f:
        f.write(CONFIG)
    print("soularr config written")
    subprocess.run(["docker", "compose", "restart", "soularr"], cwd=ROOT, check=False, capture_output=True)
    print("soularr restarted")
else:
    print("soularr config unchanged")
