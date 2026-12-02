#!/usr/bin/env python3
"""Idempotent: Sonarr and Radarr tell Jellyfin to refresh its library after every import, upgrade,
rename or delete, so new things show up right away instead of at the next scheduled scan.
Not Lidarr: its Jellyfin connection calls the old /mediabrowser/ API path, which Jellyfin 12 no longer serves (404).
Music is picked up by Jellyfin's realtime monitor (on for every library).
Reads keys from .env; prints no secrets. Run: python3 -I scripts/configure-jellyfin-refresh.py"""
import json, os, urllib.error, urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
env = dict(l.strip().split("=", 1) for l in open(f"{ROOT}/.env") if "=" in l and not l.startswith("#"))
HOST = env["BIND_ADDR"]
EVENTS = {"onDownload", "onUpgrade", "onRename", "onSeriesDelete", "onEpisodeFileDelete", "onMovieDelete", "onMovieFileDelete"}


def call(url, key, method="GET", body=None):
    r = urllib.request.Request(url, method=method, data=json.dumps(body).encode() if body is not None else None,
                               headers={"X-Api-Key": key, "Content-Type": "application/json"})
    with urllib.request.urlopen(r) as f:
        t = f.read()
        return json.loads(t) if t else None


for app, port, key, v in (("sonarr", 8989, "SONARR_API_KEY", "v3"), ("radarr", 7878, "RADARR_API_KEY", "v3")):
    base = f"http://{HOST}:{port}/api/{v}/notification"
    k = env[key]
    if any(n["implementation"] == "MediaBrowser" for n in call(base, k)):
        print(f"{app}: already set")
        continue
    s = next(x for x in call(f"{base}/schema", k) if x["implementation"] == "MediaBrowser")
    values = {"host": "jellyfin", "port": 8096, "useSsl": False, "apiKey": env["JELLYFIN_API_KEY"], "notify": False, "updateLibrary": True}
    for f in s["fields"]:
        f["value"] = values.get(f["name"], f.get("value"))
    s["name"] = "Jellyfin"
    for field in [x for x in s if x.startswith("on") and isinstance(s[x], bool)]:
        s[field] = field in EVENTS and bool(s.get("supports" + field[0].upper() + field[1:]))
    try:
        call(base, k, "POST", s)
        print(f"{app}: Jellyfin refresh added")
    except urllib.error.HTTPError as e:
        print(f"{app}: failed ({e.code})")
