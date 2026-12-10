"""Letters by topic for the website: site/data/letter-topics.json
  {topics:[{key,title,source,count}], ids:{topic key:[letter passage ids]}, weak:[ids whose topic rests on a reference alone]}
Input: build/out/letter_topics.json (build/letter_topics.py) + the finished doc shards (so ids always match the site).
Re-run after build/index.py."""
import csv, json, os, sys
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA = os.path.join(ROOT, "site", "data")
T = json.load(open(os.path.join(ROOT, "build", "out", "letter_topics.json"), encoding="utf-8"))
M = json.load(open(os.path.join(DATA, "manifest.json"), encoding="utf-8"))
lc = next(c for c in M["collections"] if c["key"] == "letters")
slug2id = {}
for k, start in enumerate(M["docShards"]):
    end = M["docShards"][k + 1] if k + 1 < len(M["docShards"]) else M["n"]
    if end <= lc["start"] or start >= lc["end"]:
        continue
    docs = json.load(open(os.path.join(DATA, "doc", f"{k}.json"), encoding="utf-8"))
    for j, d in enumerate(docs):
        i = start + j
        if lc["start"] <= i < lc["end"] and d.get("u"):
            slug2id[d["u"].rstrip("/").rsplit("/", 1)[-1]] = i
ids = {t["key"]: [] for t in T["topics"]}
missing = 0
for slug, keys in T["letters"].items():
    i = slug2id.get(slug)
    if i is None:
        missing += 1
        continue
    for k in keys:
        ids[k].append(i)
weak = set()
rp = os.path.join(ROOT, "build", "out", "letter_topics_review.csv")
if os.path.exists(rp):
    for r in csv.DictReader(open(rp, encoding="utf-8")):
        i = slug2id.get(r["letter_key"])
        if i is not None and ("reference-only" in r["how_assigned"] or "miscellaneous" in r["topics"]):
            weak.add(i)
topics = []
for t in sorted(T["topics"], key=lambda t: (t["key"] == "miscellaneous-personal", -len(ids[t["key"]]))):
    ids[t["key"]].sort()
    topics.append({"key": t["key"], "title": t["title"], "source": t["source"], "count": len(ids[t["key"]])})
json.dump({"topics": topics, "ids": ids, "weak": sorted(weak), "n": len(slug2id)}, open(os.path.join(DATA, "letter-topics.json"), "w", encoding="utf-8"), ensure_ascii=False, separators=(",", ":"))
print(f"{len(slug2id)} letters in site, {missing} topic rows without a letter, {len(topics)} topics, {sum(len(v) for v in ids.values())} assignments, {len(weak)} weak")
