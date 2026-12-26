#!/usr/bin/env python3
"""Probe dashboard agent. Runs every 10 min from probedash.timer.

Reads interface byte counters and the nftables per-(peer, protocol) sets
(probedash.nft), names each peer with RIPEstat (network holder, city,
country, lat/lon), and pushes one JSON file to S3.

Public by design: what the station observes, not how it is run. The file
holds no IPs, instance type, purchase model or zone (Region and uptime are fine). Peers are
grouped by network and city; each group has a stable short key so the
history can replay which networks were active in each 10-minute window.
"""
import hashlib
import json
import os
import subprocess
import sys
import time
import urllib.request

BUCKET = os.environ["PROBEDASH_BUCKET"]
BUCKET_REGION = os.environ["PROBEDASH_BUCKET_REGION"]
REGION = os.environ["PROBEDASH_REGION"]
SLUG = os.environ["PROBEDASH_SLUG"]
PROBE_ID = os.environ.get("PROBEDASH_PROBE_ID", "")
IFACE = os.environ.get("PROBEDASH_IFACE", "ens5")
INTERVAL_S = 600
STATE_DIR = "/var/lib/probedash"
HISTORY_POINTS = 144           # 24 h at 10 min
HISTORY_TOP = 30               # networks kept per history sample, for replay
GROUPS_MAX = 120
SET_TIMEOUT = 7200             # must match probedash.nft
NEW_LOOKUPS_PER_RUN = 60       # keep RIPEstat load polite
LOOKUP_BUDGET_S = 150          # stop naming peers well before TimeoutStartSec=300
CACHE_TTL = 7 * 86400
SOURCEAPP = "fugate-probe-dashboard"
PROTO = {"6": "tcp", "17": "udp", "1": "icmp", "58": "icmp", "tcp": "tcp", "udp": "udp", "icmp": "icmp", "ipv6-icmp": "icmp"}


def log(msg, **kw):
    print(json.dumps({"msg": msg, **kw}), flush=True)


def load(name, default):
    try:
        with open(os.path.join(STATE_DIR, name)) as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def save(name, obj):
    path = os.path.join(STATE_DIR, name)
    with open(path + ".tmp", "w") as f:
        json.dump(obj, f, separators=(",", ":"))
    os.replace(path + ".tmp", path)


def iface_bytes():
    with open("/proc/net/dev") as f:
        for line in f:
            if line.strip().startswith(IFACE + ":"):
                v = line.split(":", 1)[1].split()
                return int(v[0]), int(v[8])
    return 0, 0


def nft_json(*args):
    out = subprocess.run(["nft", "-j", "list", *args], capture_output=True, text=True, check=True).stdout
    return json.loads(out)["nftables"]


def peer_counters():
    """{ip: {"out": b, "in": b, "pk": n, "proto": {tcp: b, ...}, "ago": s}} from the four sets."""
    peers = {}
    for name, direction in (("out4", "out"), ("out6", "out"), ("in4", "in"), ("in6", "in")):
        for item in nft_json("set", "inet", "probedash", name):
            for e in item.get("set", {}).get("elem", []) or []:
                e = e.get("elem", e)
                val = e.get("val")
                if isinstance(val, dict) and "concat" in val:
                    ip, proto = val["concat"][0], PROTO.get(str(val["concat"][1]), "other")
                elif isinstance(val, str):
                    ip, proto = val, "other"
                else:
                    continue
                c = e.get("counter", {})
                p = peers.setdefault(ip, {"out": 0, "in": 0, "pk": 0, "proto": {}, "ago": SET_TIMEOUT})
                p[direction] += c.get("bytes", 0)
                p["pk"] += c.get("packets", 0)
                p["proto"][proto] = p["proto"].get(proto, 0) + c.get("bytes", 0)
                p["ago"] = min(p["ago"], max(0, SET_TIMEOUT - int(e.get("expires", SET_TIMEOUT))))
    return peers


def proto_counters():
    out = {}
    for item in nft_json("counters", "table", "inet", "probedash"):
        c = item.get("counter")
        if c:
            out[c["name"]] = c.get("bytes", 0)
    return out


def ripestat(endpoint, resource):
    url = f"https://stat.ripe.net/data/{endpoint}/data.json?resource={resource}&sourceapp={SOURCEAPP}"
    with urllib.request.urlopen(url, timeout=8) as r:
        return json.load(r)["data"]


def lookup(ip, asn_names):
    info = {"t": int(time.time())}
    try:
        ni = ripestat("network-info", ip)
        asn = (ni.get("asns") or [None])[0]
        info["asn"] = int(asn) if asn else None
        if asn and asn not in asn_names:
            asn_names[asn] = ripestat("as-overview", f"AS{asn}").get("holder") or f"AS{asn}"
        info["name"] = asn_names.get(asn, "Unknown network") if asn else "Unknown network"
    except Exception as e:
        info["name"] = "Unknown network"
        log("network-info failed", error=str(e))
    try:
        locs = ripestat("maxmind-geo-lite", ip).get("located_resources") or []
        loc = (locs[0].get("locations") or [{}])[0] if locs else {}
        info.update(city=loc.get("city") or "", country=loc.get("country") or "",
                    lat=loc.get("latitude"), lon=loc.get("longitude"))
    except Exception as e:
        log("geo failed", error=str(e))
    return info


def gkey(name, city, country):
    return hashlib.sha1(f"{name}|{city}|{country}".encode()).hexdigest()[:8]


def main():
    os.makedirs(STATE_DIR, exist_ok=True)
    now = int(time.time())
    state = load("state.json", {})
    cache = load("geo.json", {})
    asn_names = load("asn.json", {})

    peers = peer_counters()
    looked = 0
    for ip in sorted(peers, key=lambda i: -(peers[i]["out"] + peers[i]["in"])):
        hit = cache.get(ip)
        if hit and now - hit.get("t", 0) < CACHE_TTL:
            continue
        if looked >= NEW_LOOKUPS_PER_RUN or time.time() - now > LOOKUP_BUDGET_S:
            break
        cache[ip] = lookup(ip, asn_names)
        looked += 1

    # Bytes each peer moved since the last run, per peer: a peer whose set
    # element expired and came back counts from zero, and peers leaving a
    # group never make the rest of the group look new.
    prev_peer = state.get("ptot", {})
    peer_tot = {ip: p["out"] + p["in"] for ip, p in peers.items()}
    peer_delta = {ip: (b - prev_peer[ip] if b >= prev_peer.get(ip, 0) else b) if ip in prev_peer else b
                  for ip, b in peer_tot.items()}

    groups = {}
    for ip, p in peers.items():
        g = cache.get(ip)
        if not g:
            continue                      # not named yet: leave it out rather than show "Resolving"
        name, city, country = g.get("name", "Unknown network"), g.get("city", ""), g.get("country", "")
        k = gkey(name, city, country)
        x = groups.setdefault(k, {"key": k, "name": name, "asn": g.get("asn"), "city": city, "country": country,
                                  "lat": g.get("lat"), "lon": g.get("lon"), "peers": 0, "v6": 0,
                                  "bytes_out": 0, "bytes_in": 0, "packets": 0, "proto": {}, "last_seen_s": SET_TIMEOUT})
        x["peers"] += 1
        x["_delta"] = x.get("_delta", 0) + peer_delta[ip]
        x["v6"] += 1 if ":" in ip else 0
        x["bytes_out"] += p["out"]
        x["bytes_in"] += p["in"]
        x["packets"] += p["pk"]
        for pr, b in p["proto"].items():
            x["proto"][pr] = x["proto"].get(pr, 0) + b
        x["last_seen_s"] = min(x["last_seen_s"], p["ago"])
    ranked = sorted(groups.values(), key=lambda g: -(g["bytes_out"] + g["bytes_in"]))

    # Traffic rate and per-network bytes moved since the last run, for replay.
    rx, tx = iface_bytes()
    history = [h for h in state.get("history", []) if len(h) >= 3]
    last = state.get("last")
    active = {g["key"]: g.pop("_delta", 0) for g in ranked}
    active = dict(sorted(((k, v) for k, v in active.items() if v > 0), key=lambda kv: -kv[1])[:HISTORY_TOP])
    if last and now > last["t"] and rx >= last["rx"] and tx >= last["tx"]:
        dt = now - last["t"]
        history.append([now, round((rx - last["rx"]) * 8 / dt), round((tx - last["tx"]) * 8 / dt), active])
    history = history[-HISTORY_POINTS:]

    # Names and places for every key the history mentions, including networks no longer active.
    gmeta = state.get("gmeta", {})
    for g in ranked:
        gmeta[g["key"]] = {k: g[k] for k in ("name", "asn", "city", "country", "lat", "lon")}
    used = {k for h in history if len(h) > 3 for k in h[3]} | {g["key"] for g in ranked[:GROUPS_MAX]}
    gmeta = {k: v for k, v in gmeta.items() if k in used}

    day = time.strftime("%Y-%m-%d", time.gmtime(now))
    if state.get("day") != day:
        state.update(day=day, day_rx0=rx, day_tx0=tx)
    if rx < state.get("day_rx0", 0) or tx < state.get("day_tx0", 0):   # counters reset
        state.update(day_rx0=0, day_tx0=0)

    doc = {
        "schema": 2,
        "slug": SLUG,
        "probe_id": int(PROBE_ID) if PROBE_ID.isdigit() else None,
        "updated": now,
        "interval_s": INTERVAL_S,
        # Region and uptime are fine to show; instance type, Spot/On-Demand and zone are not.
        "node": {"region": REGION, "uptime_s": int(float(open("/proc/uptime").read().split()[0]))},
        "traffic": {
            "rx_bps": history[-1][1] if history else 0,
            "tx_bps": history[-1][2] if history else 0,
            "today_rx": rx - state["day_rx0"],
            "today_tx": tx - state["day_tx0"],
            "protocols": proto_counters(),
        },
        "history": history,
        "networks": gmeta,
        "peers": {"window_s": SET_TIMEOUT, "count": len(peers),
                  "networks": len({g["name"] for g in ranked}), "groups": ranked[:GROUPS_MAX]},
    }

    state.pop("gtot", None)
    state.update(last={"t": now, "rx": rx, "tx": tx}, history=history, ptot=peer_tot, gmeta=gmeta)
    save("state.json", state)
    save("geo.json", cache)
    save("asn.json", asn_names)

    body = os.path.join(STATE_DIR, "out.json")
    with open(body, "w") as f:
        json.dump(doc, f, separators=(",", ":"))
    env = dict(os.environ, AWS_USE_DUALSTACK_ENDPOINT="true")
    subprocess.run(["aws", "s3", "cp", body, f"s3://{BUCKET}/probes/{SLUG}.json", "--region", BUCKET_REGION, "--only-show-errors",
                    "--content-type", "application/json", "--cache-control", "max-age=60"],
                   check=True, env=env)
    log("pushed", peers=len(peers), groups=len(ranked), lookups=looked, active=len(active))


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        log("failed", error=str(e))
        sys.exit(1)
