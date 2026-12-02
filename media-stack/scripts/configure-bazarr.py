#!/usr/bin/env python3
"""Idempotently set up Bazarr's subtitle rules (the only rules):
  - anime (Sonarr/Radarr tag `anime`)  -> Japanese + English
  - everything else                    -> English
Connects Sonarr and Radarr, sets the providers, assigns the profiles to existing series/movies and starts a
search for missing subtitles. Reads keys from .env and Bazarr's config; prints no secrets.
Run: python3 -I scripts/configure-bazarr.py"""
import json, os, re, time, urllib.parse, urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
env = dict(l.strip().split("=", 1) for l in open(f"{ROOT}/.env") if "=" in l and not l.startswith("#"))
CFG = f"{env['APPDATA']}/bazarr/config/config.yaml"
KEY = re.search(r"^auth:\n(?:  .*\n)*?  apikey: (\S+)", open(CFG).read(), re.M).group(1)
BAZARR = f"http://{env['BIND_ADDR']}:6767/api"

ENGLISH, ANIME = "English", "Anime (Japanese + English)"
# Free providers + Jimaku (Japanese anime subtitles; its API key is set in the Bazarr UI, kept as is).
PROVIDERS = ["jimaku", "gestdown", "tvsubtitles", "podnapisi", "yifysubtitles", "embeddedsubtitles"]


def call(path, method="GET", form=None):
    data = urllib.parse.urlencode(form, doseq=True).encode() if form is not None else None
    r = urllib.request.Request(f"{BAZARR}/{path}", method=method, data=data, headers={"X-API-KEY": KEY})
    with urllib.request.urlopen(r) as f:
        t = f.read()
        return json.loads(t) if t else None


def item(i, lang):
    return {"id": i, "language": lang, "audio_exclude": "False", "audio_only_include": "False", "hi": "False", "forced": "False"}


# Keep profile ids stable when re-running: reuse ids of profiles with the same name.
current = {p["name"]: p["profileId"] for p in call("system/languages/profiles")}
en_id = current.get(ENGLISH, 1)
an_id = current.get(ANIME, 3)  # the profile list is replaced as a whole: any other profiles are removed
profiles = [
    {"profileId": en_id, "name": ENGLISH, "items": [item(1, "en")], "cutoff": None, "mustContain": [], "mustNotContain": [], "originalFormat": False, "tag": None},
    # tag: series/movies carrying the Sonarr/Radarr tag "anime" get this profile automatically
    {"profileId": an_id, "name": ANIME, "items": [item(1, "ja"), item(2, "en")], "cutoff": None, "mustContain": [], "mustNotContain": [], "originalFormat": False, "tag": "anime"},
]

call("system/settings", "POST", {
    "languages-enabled": ["en", "ja"],
    "languages-profiles": json.dumps(profiles),
    "settings-general-enabled_providers": PROVIDERS,
    "settings-general-serie_default_enabled": "true",
    "settings-general-serie_default_profile": str(en_id),
    "settings-general-movie_default_enabled": "true",
    "settings-general-movie_default_profile": str(en_id),
    "settings-general-serie_tag_enabled": "true",
    "settings-general-movie_tag_enabled": "true",
    "settings-general-use_sonarr": "true",
    "settings-general-use_radarr": "true",
    "settings-sonarr-ip": "sonarr", "settings-sonarr-port": "8989", "settings-sonarr-base_url": "/", "settings-sonarr-ssl": "false",
    "settings-sonarr-apikey": env["SONARR_API_KEY"],
    "settings-radarr-ip": "radarr", "settings-radarr-port": "7878", "settings-radarr-base_url": "/", "settings-radarr-ssl": "false",
    "settings-radarr-apikey": env["RADARR_API_KEY"],
})
print("settings saved:", ", ".join(p["name"] for p in profiles), "| providers:", ", ".join(PROVIDERS))

# Pull series/movies from Sonarr/Radarr, then assign profiles by tag.
for task in ("update_series", "update_movies"):
    call(f"system/tasks?taskid={task}", "POST")
time.sleep(20)


def assign(kind, id_key, ids_param):
    rows = call(f"{kind}?length=-1")["data"]
    for want, name in ((an_id, ANIME), (en_id, ENGLISH)):
        ids = [r[id_key] for r in rows if (("anime" in (r.get("tags") or [])) == (want == an_id)) and r.get("profileId") != want]
        if ids:
            call(kind, "POST", {ids_param: ids, "profileid": [str(want)] * len(ids)})
        print(f"{kind}: {len(ids)} set to {name}")
    return len(rows)


n_series = assign("series", "sonarrSeriesId", "seriesid")
n_movies = assign("movies", "radarrId", "radarrid")
print(f"{n_series} series, {n_movies} movies in Bazarr")

# Index subtitle files already on disk first, so existing ones count and only real gaps get searched.
for task in ("update_all_episodes", "update_all_movies"):
    call(f"system/tasks?taskid={task}", "POST")
time.sleep(45)
for task in ("wanted_search_missing_subtitles_series", "wanted_search_missing_subtitles_movies"):
    call(f"system/tasks?taskid={task}", "POST")
print("existing subtitles indexed; search for missing ones started")
