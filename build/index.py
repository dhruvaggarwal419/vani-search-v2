"""Build the static search index from out/docs.jsonl into site/data/.

Output (all fetched lazily by the browser, so a search downloads only a few small files):
  manifest.json          collections (id ranges), shard tables, sizes
  idx/<b>.bin            postings for terms hashed to bucket b (binary, see write_bucket)
  lex/<b>.json           per variant-key: spelling variants, related words, matching tags
  tag/<b>.json           exact tag -> document ids
  meta/<k>.json          result-list info for documents k*META .. k*META+META-1
  doc/<n>.json           full documents (shard n starts at manifest.docShards[n])
  refs.json              "bg3.37" -> doc id, plus lectures given on each verse
"""
import json
import math
import os
import re
import shutil
import sys
import time
from array import array
from collections import Counter, defaultdict

sys.path.insert(0, os.path.dirname(__file__))
from norm import STOP, fnv, fold, fold_str, key, vnorm  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "build", "out")
SITE = os.path.join(ROOT, "site", "data")

NB_IDX, NB_LEX, NB_TAG = 2048, 1024, 512
META = 200                 # docs per meta shard
DOC_SHARD_BYTES = 220_000  # target size of a full-document shard
MAX_POST = 5000            # keep only the best postings of very common terms
K1, B = 1.2, 0.7
# Ranking boost per collection (applied in the browser), as asked:
# Gītā > Bhāgavatam > Caitanya-caritāmṛta > other books > lectures/talks > letters > commentaries
PRIOR = {"bg": 2.0, "sb": 1.7, "cc": 1.5, "Books": 1.3, "Lectures": 1.0, "Conversations & walks": 1.0,
         "Letters": 0.8, "Ācārya commentaries": 0.7,
         "Other Scriptures": 1.3}   # same boost the Rāmāyaṇa had under "Books": ranking unchanged
HIDDEN_GROUPS = {"Ācārya commentaries"}   # v2: Ācārya commentaries are not shown (v1 keeps them)

# field weights: a word in the AI tags or the translation counts more than one in a long transcript
FIELDS = [("t", 3.0), ("r", 3.0), ("g", 4.0), ("s", 1.5), ("tl", 4.0), ("tr", 1.5), ("sy", 1.2),
          ("h", 1.0), ("p", 1.0), ("b", 1.0)]


def tag_norm(t):
    return re.sub(r"[^a-z0-9]+", " ", fold_str(t)).strip()


def ref_norm(s):
    s = fold_str(s)
    s = s.replace("bhagavad-gita", "bg").replace("srimad-bhagavatam", "sb")
    s = re.sub(r"sri caitanya-caritamrta,?\s*", "cc", s).replace("-lila", "")
    s = s.replace("canto", "").replace("valmiki ramayana", "ramayana")
    s = s.replace("–", "-")
    return re.sub(r"[^a-z0-9.\-]", "", s)


VERSE_IN_TITLE = re.compile(r"^(Bhagavad-gītā|Śrīmad-Bhāgavatam|Śrī Caitanya-caritāmṛta, (?:Ādi|Madhya|Antya)-līlā)\s+(\d+(?:\.\d+)+)")


def varint(n, out):
    while n >= 0x80:
        out.append((n & 0x7F) | 0x80)
        n >>= 7
    out.append(n)


def write_bucket(path, terms):
    """Layout: u32 nTerms; per term [u8 len][utf8][u32 nPost][u32 byteLen]; then the blobs.
    Blob = repeated varint(docId delta), varint(score*100)."""
    head, blobs = bytearray(), bytearray()
    head += len(terms).to_bytes(4, "little")
    for t, (ids, scores) in sorted(terms.items()):
        blob = bytearray()
        prev = 0
        for i, s in zip(ids, scores):
            varint(i - prev, blob)
            varint(s, blob)
            prev = i
        tb = t.encode()
        head += bytes([len(tb)]) + tb + len(ids).to_bytes(4, "little") + len(blob).to_bytes(4, "little")
        blobs += blob
    with open(path, "wb") as f:
        f.write(head + blobs)


def glossary(docs):
    """Sanskrit <-> English pairs from the word-for-word synonyms ('kāmaḥ — lust; krodhaḥ — anger')."""
    pair, by_en, by_sk = Counter(), Counter(), Counter()
    surface_en = defaultdict(Counter)
    surface_sk = defaultdict(Counter)
    for d in docs:
        sy = d.get("sy")
        if not sy:
            continue
        for part in sy.split(";"):
            if "—" not in part:
                continue
            sk, en = part.split("—", 1)
            skt = fold(sk, compounds=False)
            if len(skt) != 1 or "-" in sk:
                continue
            sk_t = skt[0]
            sk_k = key(sk_t)
            en_terms = [t for t in fold(en, compounds=False) if t not in STOP and not t.isdigit()]
            for t in set(en_terms):
                ek = key(t)
                pair[(ek, sk_k)] += 1
                by_en[ek] += 1
                by_sk[sk_k] += 1
                surface_en[ek][t] += 1
                surface_sk[sk_k][sk_t] += 1
    rel = defaultdict(list)
    for (ek, sk), c in pair.items():
        if c < 5 or len(ek) < 3 or len(sk) < 3 or ek == sk:
            continue
        # this Sanskrit word is mostly glossed with this English word, or often enough
        if c / by_sk[sk] >= 0.25 or (c >= 15 and c / by_sk[sk] >= 0.1):
            rel[ek].append((c, [t for t, _ in surface_sk[sk].most_common(3)]))
        if c / by_sk[sk] >= 0.25 and c / by_en[ek] >= 0.05:
            rel[sk].append((c, [surface_en[ek].most_common(1)[0][0]]))
    out = {}
    for k, lst in rel.items():
        lst.sort(reverse=True)
        terms = []
        for c, ts in lst[:6]:
            for t in ts:
                if t not in terms:
                    terms.append(t)
        out[k] = terms[:10]
    return out


def main():
    t0 = time.time()
    docs = [json.loads(l) for l in open(f"{OUT}/docs.jsonl")]
    colls = json.load(open(f"{OUT}/collections.json"))
    cidx = {c[0]: i for i, c in enumerate(colls)}
    N = len(docs)
    print("docs", N)

    # ---- pass 1: weighted term frequencies ----
    post_ids = defaultdict(lambda: array("I"))
    post_tf = defaultdict(lambda: array("H"))
    lengths = array("I")
    tag_docs = defaultdict(list)
    tag_disp = {}
    tag_count = Counter()
    for i, d in enumerate(docs):
        tf = Counter()
        L = 0
        for f, w in FIELDS:
            v = d.get(f)
            if not v or d.get("ni"):          # ni: shown in the reader but not searchable (cover and index pages of the article PDFs)
                continue
            if f == "t" and d.get("tw"):      # tw: title weight of article / story pages, so a title match outranks a body mention
                w = d["tw"]
            text = ", ".join(v) if isinstance(v, list) else v
            toks = fold(text)
            L += len(toks) if f == "b" else len(toks) // 2  # short fields barely affect length
            for t in toks:
                if len(t) <= 40:
                    tf[t] += w
        lengths.append(max(L, 10))
        for t, v in tf.items():
            post_ids[t].append(i)
            post_tf[t].append(min(int(v * 10), 65535))
        for g in d.get("g", []):
            n = tag_norm(g)
            if n:
                tag_docs[n].append(i)
                tag_disp.setdefault(n, g)
                tag_count[n] += 1
    avgL = sum(lengths) / N
    print(f"terms {len(post_ids)}  avgL {avgL:.0f}  tags {len(tag_docs)}  {time.time()-t0:.0f}s")

    # ---- pass 2: BM25 scores, split into buckets ----
    if os.path.exists(SITE):
        shutil.rmtree(SITE)
    for sub in ("idx", "lex", "tag", "meta", "doc"):
        os.makedirs(f"{SITE}/{sub}")
    buckets = defaultdict(dict)
    df = {}
    for t, ids in post_ids.items():
        tfs = post_tf[t]
        n = len(ids)
        df[t] = n
        idf = math.log(1 + (N - n + 0.5) / (n + 0.5))
        sc = []
        for i, tfx in zip(ids, tfs):
            tfw = tfx / 10
            s = idf * tfw * (K1 + 1) / (tfw + K1 * (1 - B + B * lengths[i] / avgL))
            sc.append(max(1, int(s * 100)))
        if n > MAX_POST:
            keep = sorted(range(n), key=lambda j: -sc[j])[:MAX_POST]
            keep.sort()
            ids_l = [ids[j] for j in keep]
            sc = [sc[j] for j in keep]
        else:
            ids_l = list(ids)
        buckets[fnv(t) % NB_IDX][t] = (ids_l, sc)
    del post_ids, post_tf
    for b in range(NB_IDX):
        write_bucket(f"{SITE}/idx/{b}.bin", buckets.get(b, {}))
    del buckets
    print(f"postings written {time.time()-t0:.0f}s")

    # ---- lex: variants, related words, tags per key ----
    variants = defaultdict(list)
    for t, n in df.items():
        if not t.isdigit() and n >= 3:  # rarer forms are mostly scraping noise ("angeri")
            variants[key(t)].append((n, t))
    rel = glossary(docs)
    tags_by_key = defaultdict(list)
    for n, c in tag_count.items():
        if c < 2:
            continue
        for w in set(n.split()):
            if w not in STOP:
                tags_by_key[key(w)].append((c, n))
    lex = defaultdict(dict)
    for k in set(variants) | set(rel):
        e = {}
        if k in variants:
            v = sorted(variants[k], reverse=True)[:14]
            e["v"] = [[t, n] for n, t in v]
        if k in rel:
            e["r"] = rel[k]
        if k in tags_by_key:
            e["t"] = [[tag_disp[n], c] for c, n in sorted(tags_by_key[k], reverse=True)[:16]]
        lex[fnv(k) % NB_LEX][k] = e
    for b in range(NB_LEX):
        json.dump(lex.get(b, {}), open(f"{SITE}/lex/{b}.json", "w"), ensure_ascii=False, separators=(",", ":"))
    tagb = defaultdict(dict)
    for n, ids in tag_docs.items():
        tagb[fnv(n) % NB_TAG][n] = [tag_disp[n], ids]
    for b in range(NB_TAG):
        json.dump(tagb.get(b, {}), open(f"{SITE}/tag/{b}.json", "w"), ensure_ascii=False, separators=(",", ":"))
    print(f"lex/tags written {time.time()-t0:.0f}s")

    # ---- meta + documents ----
    for k in range(0, N, META):
        rows = []
        for d in docs[k:k + META]:
            snip = d.get("s") or d.get("tl") or (d.get("b") or "")[:400]
            rows.append([cidx[d["c"]], d["t"], d.get("r", ""), d.get("d", ""), d.get("p", ""),
                         snip[:420], d.get("g", [])[:10], 1 if d.get("a") else 0])
        json.dump(rows, open(f"{SITE}/meta/{k // META}.json", "w"), ensure_ascii=False, separators=(",", ":"))
    starts, cur, size = [], [], 0
    def flush():
        if cur:
            json.dump(cur, open(f"{SITE}/doc/{len(starts) - 1}.json", "w"), ensure_ascii=False, separators=(",", ":"))
    for i, d in enumerate(docs):
        s = len(json.dumps(d, ensure_ascii=False).encode())
        if not cur or size + s > DOC_SHARD_BYTES or docs[i - 1]["c"] != d["c"]:
            flush()
            starts.append(i)
            cur, size = [], 0
        cur.append(d)
        size += s
    flush()

    # ---- references: verse -> book doc, verse -> lectures ----
    refs, lect = {}, defaultdict(list)
    for i, d in enumerate(docs):
        if d.get("r"):  # one verse can be in several collections (book + ācārya commentaries)
            lst = refs.setdefault(ref_norm(d["r"]), [])
            if not lst or docs[lst[-1]]["c"] != d["c"]:  # first part only of a split passage
                lst.append(i)
        m = VERSE_IN_TITLE.match(d["t"]) if d["c"].startswith("lec-") else None
        if m:
            lect[ref_norm(f"{m.group(1)} {m.group(2)}")].append(i)
    # śloka search: sound-skeleton of every verse's transliteration
    json.dump([[i, vnorm(d["tr"])] for i, d in enumerate(docs) if d.get("tr")],
              open(f"{SITE}/shloka.json", "w"), separators=(",", ":"))
    json.dump([d.get("d", "") for d in docs], open(f"{SITE}/dates.json", "w"), separators=(",", ":"))
    json.dump({"refs": refs, "lectures": lect}, open(f"{SITE}/refs.json", "w"), separators=(",", ":"))

    # table of contents per collection, for the Library pages
    os.makedirs(f"{SITE}/toc", exist_ok=True)
    by_c = defaultdict(list)
    for i, d in enumerate(docs):
        by_c[d["c"]].append(i)
    for key_, name, group in colls:
        secs, cur = [], None
        for i in by_c[key_]:
            d = docs[i]
            if group in ("Lectures", "Conversations & walks", "Letters"):
                head = (d.get("d") or "")[:4] or "Undated"
                label = d["t"][:90] + (f" · {d['d']}" if d.get("d") else "") + (f" · {d['p']}" if d.get("p") else "")
            else:
                head = d.get("h") or ""
                label = d.get("r") or d["t"][:100]
                if d.get("r") and "(part" in d["t"]:
                    label += " " + d["t"][d["t"].index("(part"):]
            if cur is None or cur[0] != head:
                cur = [head, []]
                secs.append(cur)
            cur[1].append([i, label])
        json.dump({"key": key_, "name": name, "group": group, "sections": secs},
                  open(f"{SITE}/toc/{key_}.json", "w"), ensure_ascii=False, separators=(",", ":"))

    ranges = []
    for key_, name, group in colls:
        ids = [i for i, d in enumerate(docs) if d["c"] == key_]
        ranges.append({"key": key_, "name": name, "group": group, "start": ids[0], "end": ids[-1] + 1,
                       "prior": PRIOR.get(key_, PRIOR.get(group, 1.0)), **({"hidden": 1} if group in HIDDEN_GROUPS else {})})
    json.dump({"built": time.strftime("%Y-%m-%d"), "v": time.strftime("%Y%m%d%H%M%S"), "n": N, "collections": ranges, "docShards": starts,
               "meta": META, "nbIdx": NB_IDX, "nbLex": NB_LEX, "nbTag": NB_TAG},
              open(f"{SITE}/manifest.json", "w"), ensure_ascii=False)
    print(f"done {time.time()-t0:.0f}s  docShards {len(starts)}")


if __name__ == "__main__":
    main()
