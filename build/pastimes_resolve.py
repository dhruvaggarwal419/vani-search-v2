"""Resolve the pastime cross-reference table (build/out/pastimes.json, made by pastimes_extract.py) against the passages that are
actually in the site, and write site/data/pastimes.json for the "Read Related Pastimes" bars.

Run after build/index.py (build.sh does): doc ids are the line numbers of build/out/docs.jsonl.

For every reference of every pastime row it finds the passage where the reference begins:
  verse    the verse (or the combined verse passage that contains it) exists            -> link to that passage
  chapter  the chapter exists but the verse does not (study ranges are not exact)       -> link to the chapter's first passage,
                                                                                           marked chapter-level
  missing  not even the chapter exists                                                  -> no link (listed in the report)
Caitanya-maṅgala references are PDF pages of its 245-page source PDF (one passage per page), level 'page'.
Nothing is guessed: a verse that is not in the book is never linked as if it were.

Output: {entries:[{id,section,title,note,refs:{cc|cb|ck|cm:[{kind,text,level,label,doc,alts:[{label,doc}],chapter_doc}]}}],
         by:{doc id:[entry index,...]}   # which pastime rows a passage belongs to (the passages inside each reference's ranges)
         sections, names, notes, source}"""
import json, os, re, sys
from collections import defaultdict

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "build", "out")
DATA = os.path.join(ROOT, "site", "data")
NAMES = {"cc": "Chaitanya Caritamrta", "cb": "Chaitanya Bhagavata", "cm": "Chaitanya Mangala", "ck": "Chaitanya Carita Mahakavya"}
LILA_NAME = {"Adi": "Ādi-līlā", "Madhya": "Madhya-līlā", "Antya": "Antya-līlā"}
KHANDA_NAME = {"Adi": "Ādi-khaṇḍa", "Madhya": "Madhya-khaṇḍa", "Antya": "Antya-khaṇḍa", "Sutra": "Sūtra-khaṇḍa", "Sesa": "Śeṣa-khaṇḍa"}
fold = lambda s: re.sub(r"[^a-z]", "", __import__("unicodedata").normalize("NFKD", s).encode("ascii", "ignore").decode().lower())


def load_docs():
    docs = {}
    for i, l in enumerate(open(os.path.join(OUT, "docs.jsonl"), encoding="utf-8")):
        if '"c": "cc"' in l[:30] or '"c": "cb"' in l[:30] or '"c": "ck"' in l[:30] or '"c": "cm"' in l[:30]:
            d = json.loads(l)
            docs[i] = {"c": d["c"], "r": d.get("r", ""), "h": d.get("h", ""), "v": d.get("v"), "vend": d.get("vend"), "ch": d.get("ch"), "kh": d.get("kh"), "pg": d.get("pg")}
    return docs


def verse_of(r):
    """('adi', 2, 3, 5) from 'CC Ādi 2.3-5' / 'CB Ādi 2.3' ; ('', 1, 2, 3, 3) from 'CK 1.2.3'; ints or None"""
    m = re.match(r"^(CC|CB)\s+(\S+)\s+(\d+)\.(\d+)(?:-(\d+))?$", r)
    if m:
        return (m.group(1).lower(), fold(m.group(2)), int(m.group(3)), int(m.group(4)), int(m.group(5) or m.group(4)))
    m = re.match(r"^CK\s+(\d+)\.(\d+)\.(\d+)(?:-(\d+))?$", r)
    if m:
        return ("ck", m.group(1), int(m.group(2)), int(m.group(3)), int(m.group(4) or m.group(3)))
    m = re.match(r"^CM p\. (\d+)$", r)
    if m:
        return ("cm", "", 0, int(m.group(1)), int(m.group(1)))
    return None


def main():
    P = json.load(open(os.path.join(OUT, "pastimes.json"), encoding="utf-8"))
    docs = load_docs()
    # index: (book, group, chapter) -> sorted list of (v0, v1, doc id); chapter -> first doc id
    ver = defaultdict(list); first = {}
    for i, d in sorted(docs.items()):
        k = verse_of(d["r"])
        if not k:                                                    # intro / non-verse passages of a chapter: still the chapter's first passage
            hh = d["h"]
            m = re.search(r"Chapter (\d+)", hh) or re.search(r"Sarga (\d+)", hh)
            if d["c"] in ("cc", "cb", "ck") and m:
                kh = fold(hh.split("-")[0].split("·")[0]) if d["c"] != "ck" else (re.search(r"Prakrama (\d+)", hh) or [None, ""])[1]
                first.setdefault((d["c"], kh[:4] if d["c"] != "ck" else kh, int(m.group(1))), i)
            continue
        book, grp, ch, v0, v1 = k
        key = (book, grp[:4] if book != "ck" else grp, ch)
        ver[key].append((v0, v1, i)); first.setdefault(key, i)
    for v in ver.values():
        v.sort()
    pages = {k[3]: i for i, d in docs.items() if (k := verse_of(d["r"])) and k[0] == "cm"}

    def find_verse(key, v):
        for v0, v1, i in ver.get(key, []):
            if v0 <= v <= v1:
                return i
        return None

    def first_in(key, a, b):          # the first verse of the range that the book text has (a range may begin with a verse that is not in the text)
        c = [(v0, i) for v0, v1, i in ver.get(key, []) if v1 >= a and v0 <= b]
        return min(c)[1] if c else None

    def docs_in(key, a, b):
        return [i for v0, v1, i in ver.get(key, []) if v1 >= a and v0 <= b]

    entries, by, missing, stats = [], defaultdict(set), [], defaultdict(int)
    for ei, e in enumerate(P["entries"]):
        out = {"id": e["id"], "section": e["section"], "title": e["title"], "note": e.get("note", ""), "refs": {}}
        for book in ("cc", "cb", "ck", "cm"):
            lst = []
            for r in e["refs"].get(book, []):
                x = {"kind": r.get("kind", ""), "text": r["text"], "level": None, "label": "", "doc": None, "alts": []}
                if r.get("flag"): x["flag"] = r["flag"]
                if r.get("label"): x["note"] = r["label"]
                if book in ("cc", "cb"):
                    grp = (r.get("lila") or r.get("khanda") or "")[:4].lower()
                    ch0, ch1 = r["ch"], r.get("ch_end", r["ch"])
                    nm = (LILA_NAME if book == "cc" else KHANDA_NAME)[r.get("lila") or r.get("khanda")]
                    rng = r["ranges"]
                    x["label"] = nm + " " + (str(ch0) + ("–" + str(ch1) if ch1 != ch0 else "") if not rng else str(ch0) + "." + ", ".join(f"{a}" if a == b else f"{a}-{b}" for a, b in rng))
                    key = (book, grp, ch0)
                    if rng:
                        i = find_verse(key, rng[0][0])
                        if i is not None: x["level"], x["doc"] = "verse", i
                        else:
                            i = first_in(key, rng[0][0], rng[0][1])
                            if i is not None: x["level"], x["doc"], x["shift"] = "verse", i, rng[0][0]     # verse a is not in the text: opens the first one that is
                            elif key in first: x["level"], x["doc"] = "chapter", first[key]
                        for a, b in rng[1:]:
                            j = find_verse(key, a) or first_in(key, a, b)
                            if j is not None: x["alts"].append({"label": f"{a}" if a == b else f"{a}-{b}", "doc": j})
                        for a, b in rng:
                            for j in docs_in(key, a, b): by[j].add(ei)
                    else:
                        if key in first: x["level"], x["doc"] = "chapter", first[key]
                        for c in range(ch0, ch1 + 1):
                            for v0, v1, j in ver.get((book, grp, c), []): by[j].add(ei)
                    x["chapter_doc"] = first.get(key)
                elif book == "ck":
                    pk, sg, rng = str(r["prakrama"]), r["sarga"], r["ranges"]
                    x["label"] = f"Prakrama {pk} · Sarga {sg}" + (" · verses " + ", ".join(f"{a}" if a == b else f"{a}-{b}" for a, b in rng) if rng else "")
                    key = ("ck", pk, sg)
                    if rng:
                        i = find_verse(key, rng[0][0])
                        if i is not None: x["level"], x["doc"] = "verse", i
                        else:
                            i = first_in(key, rng[0][0], rng[0][1])
                            if i is not None: x["level"], x["doc"], x["shift"] = "verse", i, rng[0][0]     # verse a is not in the text: opens the first one that is
                            elif key in first: x["level"], x["doc"] = "chapter", first[key]
                        for a, b in rng[1:]:
                            j = find_verse(key, a) or first_in(key, a, b)
                            if j is not None: x["alts"].append({"label": f"{a}" if a == b else f"{a}-{b}", "doc": j})
                        for a, b in rng:
                            for j in docs_in(key, a, b): by[j].add(ei)
                    else:
                        if key in first: x["level"], x["doc"] = "chapter", first[key]
                        for v0, v1, j in ver.get(key, []): by[j].add(ei)
                    x["chapter_doc"] = first.get(key)
                else:   # cm: source pages of the 245-page PDF
                    pg = r["pages"]
                    x["label"] = f"{KHANDA_NAME[r['khanda']]}, chapter {r['ch']} · source pp. " + ", ".join(f"{a}" if a == b else f"{a}-{b}" for a, b in pg)
                    if pg and pg[0][0] in pages:
                        x["level"], x["doc"] = "page", pages[pg[0][0]]
                        for a, b in pg[1:]:
                            if a in pages: x["alts"].append({"label": f"pp. {a}" if a == b else f"pp. {a}-{b}", "doc": pages[a]})
                        for a, b in pg:
                            for p in range(a, b + 1):
                                if p in pages: by[pages[p]].add(ei)
                stats[(book, x["level"])] += 1
                if x["doc"] is None: missing.append((e["id"], book, r["text"]))
                lst.append(x)
            out["refs"][book] = lst
        entries.append(out)
    res = {"source": P["source"], "notes": P.get("notes", ""), "sections": P["sections"], "names": NAMES, "entries": entries,
           "by": {str(i): sorted(s) for i, s in sorted(by.items())}}
    os.makedirs(DATA, exist_ok=True)
    json.dump(res, open(os.path.join(DATA, "pastimes.json"), "w", encoding="utf-8"), ensure_ascii=False, separators=(",", ":"))
    print("resolved:", {f"{b}/{l}": n for (b, l), n in sorted(stats.items(), key=lambda x: str(x))})
    print(f"passages linked to a pastime: {len(by)}; references with no link: {len(missing)}")
    for m in missing[:40]: print("  NO LINK", m)
    json.dump({"missing": missing, "stats": {f"{b}/{l}": n for (b, l), n in stats.items()}}, open(os.path.join(OUT, "pastimes_report.json"), "w"), indent=1)


if __name__ == "__main__":
    main()
