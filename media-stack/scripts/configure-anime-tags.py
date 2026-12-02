#!/usr/bin/env python3
"""Idempotent: "anime" is a tag, not a folder. Ensures an `anime` tag plus an Auto Tagging rule in Sonarr
(series type = Anime) and Radarr (genre Animation + original language Japanese), so anime is tagged however it
was added. Anime still lives in /data/media/tv and /data/media/movies. Prints no secrets."""
import json, os, urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
env = dict(l.strip().split("=", 1) for l in open(f"{ROOT}/.env") if "=" in l and not l.startswith("#"))
HOST = env["BIND_ADDR"]

def call(port, key, path, method="GET", body=None):
    r = urllib.request.Request(f"http://{HOST}:{port}/api/v3/{path}", method=method,
                               headers={"X-Api-Key": key, "Content-Type": "application/json"},
                               data=json.dumps(body).encode() if body is not None else None)
    with urllib.request.urlopen(r) as f:
        t = f.read()
        return json.loads(t) if t else None

def spec(port, key, impl, name, value):
    s = next(x for x in call(port, key, "autotagging/schema") if x["implementation"] == impl)
    s["fields"][0]["value"] = value
    return {**s, "name": name, "negate": False, "required": True}

def ensure(app, port, key, specs):
    tags = {t["label"]: t["id"] for t in call(port, key, "tag")}
    tag = tags.get("anime") or call(port, key, "tag", "POST", {"label": "anime"})["id"]
    rule = {"name": "Anime", "removeTagsAutomatically": True, "tags": [tag], "specifications": specs}
    cur = [a for a in call(port, key, "autotagging") if a["name"] == "Anime"]
    if cur:
        call(port, key, f"autotagging/{cur[0]['id']}", "PUT", {**rule, "id": cur[0]["id"]}); print(app, "rule updated")
    else:
        call(port, key, "autotagging", "POST", rule); print(app, "rule created")
    return tag

s, r = (8989, env["SONARR_API_KEY"]), (7878, env["RADARR_API_KEY"])
ensure("sonarr", *s, [spec(*s, "SeriesTypeSpecification", "Anime", 2)])
ensure("radarr", *r, [spec(*r, "GenreSpecification", "Animation", ["Animation"]),
                      spec(*r, "OriginalLanguageSpecification", "Japanese", 8)])
