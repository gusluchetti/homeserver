#!/usr/bin/env python3
"""Idempotently set qBittorrent's seeding rules:
  - categories sonarr / radarr / lidarr: remove torrent + files at ratio 2.00 or after 30 days seeding
    (library copies are hardlinks, so only the extra torrent copy goes)
  - every torrent tagged `keep`: no share limits, never removed
  - global download limit QBIT_DOWNLOAD_LIMIT_MBS (MB/s, 0 or unset = unlimited): a download at the line's full
    speed fills the router's buffers, DNS lookups fail, and Prowlarr benches indexers for up to 30 minutes
Torrents added by hand without a category keep the global rule (stop at ratio 2.00, never deleted).
Logs in with the account Sonarr already uses (read-only from Sonarr's DB); prints no secrets.
Run: python3 -I scripts/configure-qbittorrent.py"""
import http.cookiejar, json, os, sqlite3, urllib.parse, urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
env = dict(l.strip().split("=", 1) for l in open(f"{ROOT}/.env") if "=" in l and not l.startswith("#"))
HOST = env["BIND_ADDR"]
QB = f"http://{HOST}:8081/api/v2"
RATIO, SEED_MINUTES = 2, 30 * 24 * 60
CATEGORIES = ("sonarr", "radarr", "lidarr")

db = sqlite3.connect(f"file:{env['APPDATA']}/sonarr/sonarr.db?mode=ro", uri=True)
login = json.loads(db.execute("SELECT Settings FROM DownloadClients WHERE Implementation = 'QBittorrent' LIMIT 1").fetchone()[0])
db.close()

op = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
op.open(urllib.request.Request(f"{QB}/auth/login", data=urllib.parse.urlencode({"username": login["username"], "password": login["password"]}).encode(),
                               headers={"Referer": f"http://{HOST}:8081"}))
get = lambda p: json.loads(op.open(f"{QB}/{p}").read())
post = lambda p, d: op.open(urllib.request.Request(f"{QB}/{p}", data=urllib.parse.urlencode(d).encode()))

cats = get("torrents/categories")
for c in CATEGORIES:
    form = {"category": c, "savePath": f"/data/torrents/{c}", "ratioLimit": RATIO, "seedingTimeLimit": SEED_MINUTES,
            "inactiveSeedingTimeLimit": -2, "shareLimitAction": "RemoveWithContent", "shareLimitsMode": "Default"}
    post("torrents/editCategory" if c in cats else "torrents/createCategory", form)
    print(f"category {c}: ratio {RATIO} or {SEED_MINUTES // 1440} days -> remove with files")

post("torrents/createTags", {"tags": "keep"})
keep = [t["hash"] for t in get("torrents/info?tag=keep")]
if keep:
    post("torrents/setShareLimits", {"hashes": "|".join(keep), "ratioLimit": -1, "seedingTimeLimit": -1, "inactiveSeedingTimeLimit": -1,
                                     "shareLimitAction": "Stop", "shareLimitsMode": "Default"})
print(f"tag keep: {len(keep)} torrent(s) without limits")

limit_mbs = float(env.get("QBIT_DOWNLOAD_LIMIT_MBS", "0").split("#")[0].strip() or 0)
post("app/setPreferences", {"json": json.dumps({"dl_limit": int(limit_mbs * 1e6)})})
print(f"download limit: {f'{limit_mbs:g} MB/s' if limit_mbs > 0 else 'unlimited'}")
