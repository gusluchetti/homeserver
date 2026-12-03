#!/usr/bin/env python3
"""Idempotent: "Skip Intro" / "Skip Credits" buttons in Jellyfin, for every series (anime or not).
  - adds the Intro Skipper plugin repository (intro-skipper.org; it hands out the build for this Jellyfin version)
    and installs the plugin; Jellyfin must restart once after the first install, then re-run this script
  - the plugin finds the intro and credits of each episode by comparing the audio of episodes in a season
    (chromaprint), and stores them as Jellyfin media segments; clients show a skip button (or skip by themselves,
    per user: Settings > Playback > Media segments)
  - checks no library has the plugin's segment provider switched off, then starts the analysis for the whole
    library now (the plugin also analyzes new episodes as they are added, and re-runs daily)
Reads keys from .env; prints no secrets. Run: python3 -I scripts/configure-jellyfin-introskipper.py"""
import json, os, urllib.parse, urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
env = dict(l.strip().split("=", 1) for l in open(f"{ROOT}/.env") if "=" in l and not l.startswith("#"))
JF = f"http://{env['BIND_ADDR']}:8096"
PLUGIN = "Intro Skipper"
REPO = {"Name": "Intro Skipper", "Url": "https://intro-skipper.org/manifest.json", "Enabled": True}


def call(path, method="GET", body=None):
    r = urllib.request.Request(f"{JF}{path}", method=method, data=json.dumps(body).encode() if body is not None else None,
                               headers={"Authorization": f'MediaBrowser Token="{env["JELLYFIN_API_KEY"]}"', "Content-Type": "application/json"})
    with urllib.request.urlopen(r) as f:
        t = f.read()
        return json.loads(t) if t else None


repos = call("/Repositories")
if not any(r["Url"] == REPO["Url"] for r in repos):
    call("/Repositories", "POST", repos + [REPO])
    print(f"repository added: {REPO['Url']}")

plugin = next((p for p in call("/Plugins") if p["Name"] == PLUGIN), None)
if not plugin:
    call(f"/Packages/Installed/{urllib.parse.quote(PLUGIN)}?repositoryUrl={urllib.parse.quote(REPO['Url'], safe='')}", "POST")
    raise SystemExit(f"{PLUGIN} installed: restart Jellyfin (docker compose restart jellyfin), then run this again")
print(f"{PLUGIN} {plugin['Version']} {plugin['Status']}")
if plugin["Status"] != "Active":
    raise SystemExit(f"{PLUGIN} is {plugin['Status']}: restart Jellyfin, then run this again")

# Media segment providers are on unless a library lists them as disabled.
for f in call("/Library/VirtualFolders"):
    opts = f["LibraryOptions"]
    off = [p for p in opts.get("DisabledMediaSegmentProviders") or [] if PLUGIN.lower() in p.lower()]
    if off:
        opts["DisabledMediaSegmentProviders"] = [p for p in opts["DisabledMediaSegmentProviders"] if p not in off]
        call("/Library/VirtualFolders/LibraryOptions", "POST", {"Id": f["ItemId"], "LibraryOptions": opts})
        print(f"{f['Name']}: {PLUGIN} segments switched back on")

# Run the plugin's analysis now (it also runs daily, and new episodes are analyzed as they are added).
task = next((t for t in call("/ScheduledTasks") if t["Key"] == "IntroSkipperDetectSegmentsTask"), None)
if not task:
    raise SystemExit("Intro Skipper's 'Detect and Analyze Media Segments' task not found: check Dashboard > Scheduled Tasks")
if task["State"] == "Idle":
    call(f"/ScheduledTasks/Running/{task['Id']}", "POST")
print(f"'{task['Name']}': running for the whole library (also runs daily)")
