"""Writes site/data/vocab/<first two letters>.txt (every indexed word and the number of passages holding it) from the index files in
site/data/idx, so prefix searches such as devot* can list the words that start with the typed letters (the browser fetches one small
shard). Re-run after build/index.py."""
import os, struct, sys
SITE = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "site", "data")
out = []
idx = os.path.join(SITE, "idx")
for f in os.listdir(idx):
    if not f.endswith(".bin"):
        continue
    b = open(os.path.join(idx, f), "rb").read()
    n = struct.unpack_from("<I", b, 0)[0]; p = 4
    for _ in range(n):
        ln = b[p]; p += 1
        t = b[p:p + ln].decode("utf-8"); p += ln
        cnt, _bytes = struct.unpack_from("<II", b, p); p += 8
        out.append((t, cnt))
out.sort()
vd = os.path.join(SITE, "vocab")
os.makedirs(vd, exist_ok=True)
for f in os.listdir(vd):
    os.remove(os.path.join(vd, f))
shards = {}
for t, c in out:
    shards.setdefault(t[:2], []).append(f"{t}\t{c}")
for k, v in shards.items():
    open(os.path.join(vd, k + ".txt"), "w", encoding="utf-8").write("\n".join(v) + "\n")
old = os.path.join(SITE, "vocab.txt")
if os.path.exists(old):
    os.remove(old)
print("vocab", len(out), "words in", len(shards), "shards")
