#!/usr/bin/env python3
"""Idempotent: sets up Miniflux (RSS reader) and the digest email.
1. Generates MINIFLUX_DB_PASSWORD and MINIFLUX_ADMIN_PASSWORD in .env if they are empty.
2. Starts miniflux-db and miniflux, and waits until Miniflux answers.
3. Creates an API key for the digest service (MINIFLUX_API_KEY in .env) if there is none.
4. Adds the categories and feeds in config/miniflux/feeds.txt that are not there yet.
Prints no secrets. Run: python3 -I scripts/configure-miniflux.py, then: docker compose up -d --build digest"""
import base64, json, os, re, secrets, subprocess, time, urllib.error, urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ENV_PATH = f"{ROOT}/.env"


def read_env():
    env = {}
    for line in open(ENV_PATH):
        if "=" in line and not line.lstrip().startswith("#"):
            k, v = line.strip().split("=", 1)
            env[k] = v.split(" #")[0].strip().strip('"')
    return env


def set_env(key, value):
    """Set KEY=value in .env, replacing an existing (empty) line or appending one."""
    lines = open(ENV_PATH).read().splitlines()
    for i, line in enumerate(lines):
        if re.match(rf"^{key}=", line):
            lines[i] = f"{key}={value}"
            break
    else:
        lines.append(f"{key}={value}")
    with open(os.open(ENV_PATH, os.O_WRONLY | os.O_TRUNC), "w") as f:
        f.write("\n".join(lines) + "\n")


env = read_env()
for key in ("MINIFLUX_DB_PASSWORD", "MINIFLUX_ADMIN_PASSWORD"):
    if not env.get(key):
        set_env(key, secrets.token_hex(24))
        print(f"{key} generated in .env")
env = read_env()

subprocess.run(["docker", "compose", "up", "-d", "miniflux-db", "miniflux"], cwd=ROOT, check=True, capture_output=True)
BASE = f"http://{env['BIND_ADDR']}:8085"
basic = "Basic " + base64.b64encode(f"{env.get('ADMIN_USER') or 'admin'}:{env['MINIFLUX_ADMIN_PASSWORD']}".encode()).decode()


def call(path, method="GET", body=None, auth=None):
    headers = {"Authorization": auth} if auth else {"X-Auth-Token": env["MINIFLUX_API_KEY"]}
    r = urllib.request.Request(BASE + path, method=method, headers={**headers, "Content-Type": "application/json"},
                               data=json.dumps(body).encode() if body is not None else None)
    with urllib.request.urlopen(r, timeout=60) as f:
        t = f.read()
        return json.loads(t) if t else None


for _ in range(60):
    try:
        urllib.request.urlopen(f"{BASE}/healthcheck", timeout=5)
        break
    except (urllib.error.URLError, OSError):
        time.sleep(2)
else:
    raise SystemExit("Miniflux did not come up; check: docker compose logs miniflux")

if not env.get("MINIFLUX_API_KEY"):
    created = call("/v1/api-keys", "POST", {"description": f"digest {time.strftime('%Y-%m-%d')}"}, auth=basic)
    set_env("MINIFLUX_API_KEY", created["token"])
    env = read_env()
    print("MINIFLUX_API_KEY created in .env")

feeds = []
for line in open(f"{ROOT}/config/miniflux/feeds.txt"):
    line = line.strip()
    if not line or line.startswith("#"):
        continue
    parts = [p.strip() for p in line.split("|", 3)]  # the filter may itself contain "|"
    if len(parts) < 3:
        raise SystemExit(f"feeds.txt: need 'category | name | url': {line}")
    rule = parts[3] if len(parts) > 3 else ""
    kind, _, rules = rule.partition(":")
    if rule and kind not in ("keep", "block"):
        raise SystemExit(f"feeds.txt: filter must start with keep: or block: ({line})")
    feeds.append({"category": parts[0], "title": parts[1], "url": parts[2],
                  "keep_filter_entry_rules": rules if kind == "keep" else "",
                  "block_filter_entry_rules": rules if kind == "block" else ""})


def report(e, what):
    detail = ""
    try:
        detail = json.loads(e.read()).get("error_message", "")[:160]
    except Exception:
        pass
    print(f"FAILED ({e.code}): {what} {detail}")


categories = {c["title"].lower(): c["id"] for c in call("/v1/categories")}
existing = {f["feed_url"]: f for f in call("/v1/feeds")}
for f in feeds:
    if f["category"].lower() not in categories:
        categories[f["category"].lower()] = call("/v1/categories", "POST", {"title": f["category"]})["id"]
        print(f"category added: {f['category']}")
    want = {"title": f["title"], "category_id": categories[f["category"].lower()],
            "keep_filter_entry_rules": f["keep_filter_entry_rules"], "block_filter_entry_rules": f["block_filter_entry_rules"]}
    have = existing.get(f["url"])
    try:
        if not have:
            new_id = call("/v1/feeds", "POST", {"feed_url": f["url"], **{k: v for k, v in want.items() if k != "title"}})["feed_id"]
            call(f"/v1/feeds/{new_id}", "PUT", {"title": f["title"]})
            print(f"feed added: {f['category']}: {f['title']}")
        else:
            current = {"title": have["title"], "category_id": have["category"]["id"],
                       "keep_filter_entry_rules": have.get("keep_filter_entry_rules", ""),
                       "block_filter_entry_rules": have.get("block_filter_entry_rules", "")}
            if current != want:
                call(f"/v1/feeds/{have['id']}", "PUT", want)
                print(f"feed updated: {f['category']}: {f['title']}")
    except urllib.error.HTTPError as e:
        report(e, f"{f['category']}: {f['url']}")
