"""Complete passage lists for the very common words.

build/index.py keeps only the 5,000 best passages for a word that occurs in more (MAX_POST). That is right for ranking, but
a strict query (a AND b, NOT b, "a b", NEAR) must see every passage. This writes site/data/full/<b>.bin with the complete
passage list of every capped word (same binary layout as idx/, scores all 1), read straight from the finished site/data/doc
shards, so it never disagrees with the ids the site uses. Re-run after build/index.py (build.sh does)."""
import json, os, struct, sys
from multiprocessing import Pool

sys.path.insert(0, os.path.dirname(__file__))
from norm import fnv, fold  # noqa: E402

DATA = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "site", "data")
FIELDS = ["t", "r", "g", "s", "tl", "tr", "sy", "h", "p", "b"]     # same list as index.py
MAX_POST = 5000
NB_FULL = 64


def capped_terms():
    out = set()
    d = os.path.join(DATA, "idx")
    for f in os.listdir(d):
        if not f.endswith(".bin"):
            continue
        b = open(os.path.join(d, f), "rb").read()
        n = struct.unpack_from("<I", b, 0)[0]; p = 4
        for _ in range(n):
            ln = b[p]; p += 1
            t = b[p:p + ln].decode(); p += ln
            cnt, _by = struct.unpack_from("<II", b, p); p += 8
            if cnt >= MAX_POST:
                out.add(t)
    return out


def work(args):
    shard, base, terms = args
    docs = json.load(open(os.path.join(DATA, "doc", f"{shard}.json"), encoding="utf-8"))
    found = {}
    for k, d in enumerate(docs):
        seen = set()
        for f in FIELDS:
            v = d.get(f)
            if not v:
                continue
            for t in fold(", ".join(v) if isinstance(v, list) else v):
                if len(t) <= 40 and t in terms:
                    seen.add(t)
        for t in seen:
            found.setdefault(t, []).append(base + k)
    return found


def varint(n, out):
    while True:
        b = n & 0x7F; n >>= 7
        if n:
            out.append(b | 0x80)
        else:
            out.append(b); return


def write_bucket(path, terms):
    head, blobs = bytearray(), bytearray()
    head += len(terms).to_bytes(4, "little")
    for t, ids in sorted(terms.items()):
        blob = bytearray(); prev = 0
        for i in ids:
            varint(i - prev, blob); varint(1, blob); prev = i
        tb = t.encode()
        head += bytes([len(tb)]) + tb + len(ids).to_bytes(4, "little") + len(blob).to_bytes(4, "little")
        blobs += blob
    open(path, "wb").write(head + blobs)


if __name__ == "__main__":
    M = json.load(open(os.path.join(DATA, "manifest.json")))
    terms = capped_terms()
    print(len(terms), "capped words")
    jobs = [(k, s, terms) for k, s in enumerate(M["docShards"])]
    merged = {}
    with Pool() as pool:
        for r in pool.imap(work, jobs, chunksize=8):
            for t, ids in r.items():
                merged.setdefault(t, []).extend(ids)
    out = os.path.join(DATA, "full")
    os.makedirs(out, exist_ok=True)
    for f in os.listdir(out):
        os.remove(os.path.join(out, f))
    bk = [{} for _ in range(NB_FULL)]
    for t, ids in merged.items():
        bk[fnv(t) % NB_FULL][t] = sorted(ids)
    for b in range(NB_FULL):
        write_bucket(os.path.join(out, f"{b}.bin"), bk[b])
    M["nbFull"] = NB_FULL
    json.dump(M, open(os.path.join(DATA, "manifest.json"), "w", encoding="utf-8"), ensure_ascii=False, separators=(",", ":"))
    tot = sum(len(v) for v in merged.values())
    print("full lists:", len(merged), "words,", tot, "ids;", os.popen(f"du -sh {out}").read().strip())
