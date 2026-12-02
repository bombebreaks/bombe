# SPDX-License-Identifier: AGPL-3.0-only
"""Snapshot of the 160 Bitcoin puzzle addresses: taken from the 2015 puzzle transaction's outputs (output n-1 is
puzzle n), with each address's confirmed balance. Writes src/data/puzzles.json. Public Esplora API, read only."""
import json, os, sys, time, urllib.request

API = "https://blockstream.info/api"
PUZZLE_TX = "08389f34c98c606322740c0be6a7125d9860bb8d5cb182c02f98461e5fa6cd15"
UA = {"user-agent": "bombe-puzzles/0.1"}
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "src", "data", "puzzles.json")

def get(path, tries=4):
    for i in range(tries):
        try:
            return urllib.request.urlopen(urllib.request.Request(API + path, headers=UA), timeout=25).read().decode()
        except Exception as e:
            if i == tries - 1:
                raise
            time.sleep(2 + 2 * i)

tx = json.loads(get(f"/tx/{PUZZLE_TX}"))
outs = tx["vout"]
print("outputs", len(outs), "block", tx["status"].get("block_height"))
assert outs[70]["scriptpubkey_address"] == "1PWo3JeB9jrGwfHDNpdGK54CRas7fsVzXU", "output 70 is not puzzle #71"
height = int(get("/blocks/tip/height"))
rows = []
for n in range(1, 161):
    addr = outs[n - 1]["scriptpubkey_address"]
    s = json.loads(get(f"/address/{addr}"))["chain_stats"]
    bal = s["funded_txo_sum"] - s["spent_txo_sum"]
    prize = n * 10_000_000  # n/10 BTC since April 2023 (n/100 from 2017)
    solved = s["spent_txo_count"] > 0 and bal < prize // 2
    rows.append({"n": n, "address": addr, "sats": bal, "solved": solved})
    time.sleep(0.25)
open_ = [r for r in rows if not r["solved"]]
total = sum(r["sats"] for r in open_)
snap = {"block": height, "takenAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "puzzles": rows}
json.dump(snap, open(OUT, "w"), indent=1)
print("open", len(open_), "solved", 160 - len(open_), "open BTC", round(total / 1e8, 4))
print("open list:", [r["n"] for r in open_][:40], "...")
print("solved above 70:", [r["n"] for r in rows if r["solved"] and r["n"] > 70])
