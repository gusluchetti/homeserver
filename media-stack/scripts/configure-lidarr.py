#!/usr/bin/env python3
"""Idempotently set up Lidarr: quality profile (FLAC, MP3/AAC 320 fallback), metadata profile (albums + EPs),
root folder /data/media/music, qBittorrent download client (category lidarr, same login as Sonarr's), and the
Lidarr app in Prowlarr. Reads keys from .env and the apps' config files; prints no secrets.
Run: python3 -I scripts/configure-lidarr.py"""
import json, os, re, sqlite3, urllib.parse, urllib.request, http.cookiejar

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
env = dict(l.strip().split("=", 1) for l in open(f"{ROOT}/.env") if "=" in l and not l.startswith("#"))
APPDATA, HOST = env["APPDATA"], env["BIND_ADDR"]
LIDARR = f"http://{HOST}:8686/api/v1"
PROWLARR = f"http://{HOST}:9696/api/v1"
LKEY = env["LIDARR_API_KEY"]
PKEY = re.search(r"<ApiKey>([^<]+)", open(f"{APPDATA}/prowlarr/config.xml").read()).group(1)

QUALITY_NAME = "Lossless + 320"
METADATA_NAME = "Albums + EPs"
CATEGORY = "lidarr"


def call(url, key, method="GET", body=None):
    r = urllib.request.Request(url, method=method, headers={"X-Api-Key": key, "Content-Type": "application/json"},
                               data=json.dumps(body).encode() if body is not None else None)
    with urllib.request.urlopen(r) as f:
        t = f.read()
        return json.loads(t) if t else None


def upsert(base, key, path, name, body):
    cur = [x for x in call(f"{base}/{path}", key) if x["name"] == name]
    if cur:
        body["id"] = cur[0]["id"]
        call(f"{base}/{path}/{cur[0]['id']}", key, "PUT", body)
        print(f"{path} '{name}' updated")
        return cur[0]["id"]
    out = call(f"{base}/{path}", key, "POST", body)
    print(f"{path} '{name}' created")
    return out["id"]


def set_field(fields, name, value):
    for f in fields:
        if f["name"] == name:
            f["value"] = value
            return
    raise KeyError(name)


# --- quality profile: FLAC preferred, MP3/AAC 320 (and V0) accepted, upgrades stop at lossless
qp = call(f"{LIDARR}/qualityprofile/schema", LKEY)
cutoff = None
for item in qp["items"]:
    name = item.get("name") or item["quality"]["name"]
    item["allowed"] = name in ("Lossless", "High Quality Lossy")
    if name == "Lossless":
        cutoff = item["id"]
qp.update(name=QUALITY_NAME, upgradeAllowed=True, cutoff=cutoff)
qp_id = upsert(LIDARR, LKEY, "qualityprofile", QUALITY_NAME, qp)

# --- metadata profile: official studio albums and EPs (no live, compilations, singles, bootlegs)
std = next(p for p in call(f"{LIDARR}/metadataprofile", LKEY) if p["name"] == "Standard")
mp = {k: v for k, v in std.items() if k != "id"}
mp["name"] = METADATA_NAME
for t in mp["primaryAlbumTypes"]:
    t["allowed"] = t["albumType"]["name"] in ("Album", "EP")
for t in mp["secondaryAlbumTypes"]:
    t["allowed"] = t["albumType"]["name"] == "Studio"
for t in mp["releaseStatuses"]:
    t["allowed"] = t["releaseStatus"]["name"] == "Official"
mp_id = upsert(LIDARR, LKEY, "metadataprofile", METADATA_NAME, mp)

# --- root folder
roots = call(f"{LIDARR}/rootfolder", LKEY)
root = dict(name="Music", path="/data/media/music", defaultQualityProfileId=qp_id, defaultMetadataProfileId=mp_id,
            defaultMonitorOption="existing", defaultNewItemMonitorOption="none", defaultTags=[])
cur = [r for r in roots if r["path"].rstrip("/") == "/data/media/music"]
if cur:
    root["id"] = cur[0]["id"]
    call(f"{LIDARR}/rootfolder/{cur[0]['id']}", LKEY, "PUT", root)
    print("rootfolder updated")
else:
    call(f"{LIDARR}/rootfolder", LKEY, "POST", root)
    print("rootfolder created")

# --- qBittorrent: reuse the login Sonarr already has (read-only from Sonarr's DB, never printed)
db = sqlite3.connect(f"file:{APPDATA}/sonarr/sonarr.db?mode=ro", uri=True)
settings = json.loads(db.execute("SELECT Settings FROM DownloadClients WHERE Implementation = 'QBittorrent' LIMIT 1").fetchone()[0])
db.close()
qb_user, qb_pass = settings["username"], settings["password"]

# category with the same save-path layout as sonarr/radarr
jar = http.cookiejar.CookieJar()
op = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))
QB = f"http://{HOST}:8081/api/v2"
op.open(urllib.request.Request(f"{QB}/auth/login", data=urllib.parse.urlencode({"username": qb_user, "password": qb_pass}).encode(),
                               headers={"Referer": f"http://{HOST}:8081"}))
cats = json.loads(op.open(f"{QB}/torrents/categories").read())
form = urllib.parse.urlencode({"category": CATEGORY, "savePath": f"/data/torrents/{CATEGORY}"}).encode()
op.open(urllib.request.Request(f"{QB}/torrents/{'editCategory' if CATEGORY in cats else 'createCategory'}", data=form))
print(f"qbittorrent category '{CATEGORY}' {'updated' if CATEGORY in cats else 'created'}")

schema = next(s for s in call(f"{LIDARR}/downloadclient/schema", LKEY) if s["implementation"] == "QBittorrent")
for k, v in dict(host="qbittorrent", port=8081, username=qb_user, password=qb_pass, musicCategory=CATEGORY).items():
    set_field(schema["fields"], k, v)
schema.update(name="qBittorrent", enable=True, priority=1, removeCompletedDownloads=True, removeFailedDownloads=True)
upsert(LIDARR, LKEY, "downloadclient", "qBittorrent", schema)

# --- media management: rename tracks, keep the same permissions model as the other apps
mm = call(f"{LIDARR}/config/mediamanagement", LKEY)
mm.update(copyUsingHardlinks=True)
call(f"{LIDARR}/config/mediamanagement/{mm['id']}", LKEY, "PUT", mm)
naming = call(f"{LIDARR}/config/naming", LKEY)
# Disc folders are always "Disc NN": Jellyfin only merges disc subfolders named CD/Disc/Disk/Digital Media/Vol,
# so Lidarr's default "{Medium Format} NN" (e.g. "Cassette 01", "Vinyl 01") would split one album into several.
naming.update(renameTracks=True, multiDiscTrackFormat="{Album Title} ({Release Year})/Disc {medium:00}/{Artist Name} - {Album Title} - {track:00} - {Track Title}")
call(f"{LIDARR}/config/naming/{naming['id']}", LKEY, "PUT", naming)
print("media management: hardlinks on, track renaming on, disc folders 'Disc NN'")

# --- Prowlarr: sync indexers to Lidarr
app = next(s for s in call(f"{PROWLARR}/applications/schema", PKEY) if s["implementation"] == "Lidarr")
for k, v in dict(prowlarrUrl="http://prowlarr:9696", baseUrl="http://lidarr:8686", apiKey=LKEY).items():
    set_field(app["fields"], k, v)
app.update(name="Lidarr", syncLevel="fullSync")
upsert(PROWLARR, PKEY, "applications", "Lidarr", app)
call(f"{PROWLARR}/command", PKEY, "POST", {"name": "ApplicationIndexerSync"})
print("prowlarr indexer sync triggered")
