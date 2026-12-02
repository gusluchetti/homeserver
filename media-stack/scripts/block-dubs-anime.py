#!/usr/bin/env python3
"""Idempotent: custom format that blocks Spanish/Portuguese-dub-only releases, scored -10000 in the anime profile (Sonarr + Radarr)."""
import json, os, urllib.request
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
env = dict(l.strip().split("=", 1) for l in open(f"{ROOT}/.env") if "=" in l and not l.startswith("#"))
CF = "Anime: Foreign dub (blocked)"
RX = r"\b(doblaje|latino|castellano|dublado|dublagem|dubbed)\b"
def call(u, k, m="GET", b=None):
    r = urllib.request.Request(u, method=m, headers={"X-Api-Key": k, "Content-Type": "application/json"}, data=json.dumps(b).encode() if b is not None else None)
    with urllib.request.urlopen(r) as f:
        t = f.read(); return json.loads(t) if t else None
for port, keyname in ((8989, "SONARR_API_KEY"), (7878, "RADARR_API_KEY")):
    base, k = f"http://{env['BIND_ADDR']}:{port}/api/v3", env[keyname]
    cf = next((c for c in call(f"{base}/customformat", k) if c["name"] == CF), None)
    spec = [{"name": "foreign dub", "implementation": "ReleaseTitleSpecification", "negate": False, "required": True, "fields": [{"name": "value", "value": RX}]}]
    body = {"name": CF, "includeCustomFormatWhenRenaming": False, "specifications": spec}
    cf = call(f"{base}/customformat/{cf['id']}", k, "PUT", {**body, "id": cf["id"]}) if cf else call(f"{base}/customformat", k, "POST", body)
    for p in call(f"{base}/qualityprofile", k):
        if "Anime" not in p["name"]: continue
        items = [i for i in p["formatItems"] if i["format"] != cf["id"]] + [{"format": cf["id"], "name": CF, "score": -10000}]
        call(f"{base}/qualityprofile/{p['id']}", k, "PUT", {**p, "formatItems": items})
        print(port, p["name"], "-> blocked dubs")
