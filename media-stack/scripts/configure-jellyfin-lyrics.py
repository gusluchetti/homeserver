#!/usr/bin/env python3
"""Idempotent: lyrics for all music in Jellyfin.
  - installs the official "LrcLib Lyrics" plugin (synced lyrics from lrclib.net); Jellyfin must restart once after
    the first install, then re-run this script
  - Music library: LrcLib as lyrics fetcher, lyrics saved as .lrc next to the tracks (kept if Jellyfin is rebuilt)
  - refreshes the Music library and runs "Download missing lyrics" now (Jellyfin runs it daily for new music)
Reads keys from .env; prints no secrets. Run: python3 -I scripts/configure-jellyfin-lyrics.py"""
import json, os, urllib.parse, urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
env = dict(l.strip().split("=", 1) for l in open(f"{ROOT}/.env") if "=" in l and not l.startswith("#"))
JF = f"http://{env['BIND_ADDR']}:8096"
PLUGIN = "LrcLib Lyrics"


def call(path, method="GET", body=None):
    r = urllib.request.Request(f"{JF}{path}", method=method, data=json.dumps(body).encode() if body is not None else None,
                               headers={"Authorization": f'MediaBrowser Token="{env["JELLYFIN_API_KEY"]}"', "Content-Type": "application/json"})
    with urllib.request.urlopen(r) as f:
        t = f.read()
        return json.loads(t) if t else None


plugin = next((p for p in call("/Plugins") if p["Name"] == PLUGIN), None)
if not plugin:
    call(f"/Packages/Installed/{urllib.parse.quote(PLUGIN)}", "POST")
    raise SystemExit(f"{PLUGIN} installed: restart Jellyfin (docker compose restart jellyfin), then run this again")
print(f"{PLUGIN} {plugin['Version']} {plugin['Status']}")

music = next(f for f in call("/Library/VirtualFolders") if f["CollectionType"] == "music")
opts = music["LibraryOptions"]
opts["SaveLyricsWithMedia"] = True
opts["DisabledLyricFetchers"] = []
opts["LyricFetcherOrder"] = [PLUGIN]
call("/Library/VirtualFolders/LibraryOptions", "POST", {"Id": music["ItemId"], "LibraryOptions": opts})
print("Music library: LrcLib lyrics on, saved as .lrc next to tracks")

q = urllib.parse.urlencode({"Recursive": "true", "metadataRefreshMode": "FullRefresh", "imageRefreshMode": "Default",
                            "replaceAllMetadata": "false", "replaceAllImages": "false", "regenerateTrickplay": "false"})
call(f"/Items/{music['ItemId']}/Refresh?{q}", "POST")
# The library refresh alone doesn't fetch lyrics for tracks Jellyfin already knows: run the built-in task
# (it also runs by itself every 24 h, which covers new music).
task = next(t for t in call("/ScheduledTasks") if t["Key"] == "DownloadLyrics" or t["Name"] == "Download missing lyrics")
call(f"/ScheduledTasks/Running/{task['Id']}", "POST")
print("'Download missing lyrics' started (also runs daily)")
