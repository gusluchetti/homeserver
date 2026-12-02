#!/usr/bin/env python3
"""Idempotently register Sonarr/Radarr in Seerr, with anime routing. Reads keys from .env / Seerr settings.json; prints no secrets."""
import json, os, sys, urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
env = dict(l.strip().split("=", 1) for l in open(f"{ROOT}/.env") if "=" in l and not l.startswith("#"))
APPDATA, HOST = env["APPDATA"], env["BIND_ADDR"]
SEERR = f"http://{HOST}:5055/api/v1"
seerr_key = json.load(open(f"{APPDATA}/seerr/settings.json"))["main"]["apiKey"]

def call(url, key, method="GET", body=None, hdr="X-Api-Key"):
    r = urllib.request.Request(url, method=method, headers={hdr: key, "Content-Type": "application/json"},
                               data=json.dumps(body).encode() if body is not None else None)
    with urllib.request.urlopen(r) as f:
        t = f.read()
        return json.loads(t) if t else None

def tag(port, key, label):
    return next(t["id"] for t in call(f"http://{HOST}:{port}/api/v3/tag", key) if t["label"] == label)

def profiles(port, key):
    return {p["name"]: p["id"] for p in call(f"http://{HOST}:{port}/api/v3/qualityprofile", key)}

existing = {k: call(f"{SEERR}/settings/{k}", seerr_key) for k in ("sonarr", "radarr")}

# --- Sonarr: anime series go to the same tv folder; only series type, profile and tag differ (run configure-anime-tags.py first)
sp = profiles(8989, env["SONARR_API_KEY"])
sonarr = dict(name="Sonarr", hostname="sonarr", port=8989, apiKey=env["SONARR_API_KEY"], useSsl=False, baseUrl="",
    activeProfileId=sp["Standard"], activeProfileName="Standard", activeDirectory="/data/media/tv",
    seriesType="standard", animeSeriesType="anime",
    activeAnimeProfileId=sp["[Anime] Standard"], activeAnimeProfileName="[Anime] Standard",
    activeAnimeDirectory="/data/media/tv", enableSeasonFolders=True, isDefault=True, is4k=False,
    syncEnabled=True, preventSearch=False, tags=[], animeTags=[tag(8989, env["SONARR_API_KEY"], "anime")])
# --- Radarr: Seerr has no anime routing for movies; anime movies land in movies, Radarr auto-tags them,
# media-mcp requests them with the anime profile
rp = profiles(7878, env["RADARR_API_KEY"])
radarr = dict(name="Radarr", hostname="radarr", port=7878, apiKey=env["RADARR_API_KEY"], useSsl=False, baseUrl="",
    activeProfileId=rp["Standard"], activeProfileName="Standard", activeDirectory="/data/media/movies",
    minimumAvailability="released", isDefault=True, is4k=False, syncEnabled=True, preventSearch=False, tags=[])

for kind, cfg in (("sonarr", sonarr), ("radarr", radarr)):
    cur = [s for s in existing[kind] if s["hostname"] == cfg["hostname"]]
    if cur:
        call(f"{SEERR}/settings/{kind}/{cur[0]['id']}", seerr_key, "PUT", cfg); print(kind, "updated")
    else:
        call(f"{SEERR}/settings/{kind}", seerr_key, "POST", cfg); print(kind, "created")
