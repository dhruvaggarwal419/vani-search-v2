"""Pune Stories (Stories from the Pune Compilation, 1,282-page PDF) -> one passage per PDF page + the story structure.

  python3 build/pune_ingest.py [path/to/pune_stories.pdf]      (default ~/research/articles-src/pune_stories.pdf; about 1 minute)
  python3 build/pune_pdf_split.py [same pdf]                   50-page parts site/pdf/pune-<k>.pdf

Layout of the PDF (checked on the real pages):
  p. 1-2      cover and 'How to use'
  p. 3-53     'Clickable story index': '0001.' / title / page  (the authority for titles and page numbers)
  p. 54-1243  the stories. Every entry starts with '0001. Source heading' (the heading may wrap onto a second line), then a
              metadata line 'Collection | Source PDF pages 16-18 | ...' (or 'Lecture excerpt | ...'), the text, and ends with
              'Tags: A | B | C' (the tag line may wrap; the wrapped line ends with '|').
  p. 1244-1251 'Topic and tag index' (tag -> entry numbers)
  p. 1252-1282 'A-Z story title index' (title / 'p. 340 · entry 0281')
  Each page prints its own number (running head '54' / 'Return to story index'); this equals the PDF page index (checked on all pages).

Output (build/out):
  pune_docs.jsonl          1,282 passages, line p = PDF page p
  pune_structure.json      stories with title (clickable index), page, end, tags, kind, source pages ...
  pune_title_diffs.csv     where the clickable index, the PDF outline and the A-Z index disagree on a title / page
  pune_mismatches.csv      entries whose index title words are not on the stated page (the index titles are descriptive, see report)
"""
import csv, json, os, random, re, sys, unicodedata
from collections import Counter, OrderedDict, defaultdict

import fitz

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "build", "out")
SRC = sys.argv[1] if len(sys.argv) > 1 else os.path.expanduser("~/research/articles-src/pune_stories.pdf")
PART = 50
FRONT_END, STORY0, STORY1, TAGIDX0, AZ0 = 53, 54, 1243, 1244, 1252
LIG = {"ﬁ": "fi", "ﬂ": "fl", "ﬀ": "ff", "ﬃ": "ffi", "ﬄ": "ffl", " ": " "}
fold = lambda s: re.sub(r"[^a-z0-9 ]+", " ", unicodedata.normalize("NFKD", s).encode("ascii", "ignore").decode().lower())
STOP = set("a an the and or of to in on at for from with by is are was were be as it its this that his her their".split())


def clean(s):
    for a, b in LIG.items():
        s = s.replace(a, b)
    return re.sub(r"[ \t]+", " ", s).strip()


def sig(title, n=4):
    w = [x for x in fold(title).split() if len(x) >= 3 and x not in STOP]
    return w[:n]


def main():
    doc = fitz.open(SRC)
    N = doc.page_count
    raw = {p: [clean(l) for l in doc[p - 1].get_text().split("\n")] for p in range(1, N + 1)}

    # ---- running heads: page number must be printed on the page and equal the PDF page index
    nomatch = []
    for p in range(2, N + 1):
        if str(p) not in raw[p][:6]:
            nomatch.append(p)

    def strip_head(p):
        """(lines without the running head / page number / link text, index offset of the first kept line)"""
        L = raw[p]
        drop = set()
        for i, l in enumerate(L[:7]):
            if l.startswith("Pune compilation |") or l in ("Return to story index", "Return to A-Z index") or l == str(p) or \
               l.startswith("PUNE STORIES") or l.startswith("Page references point to the unchanged"):
                drop.add(i)
        return [(i, l) for i, l in enumerate(L) if i not in drop and l != ""]

    body = {p: strip_head(p) for p in range(1, N + 1)}

    # ---- the clickable index (pages 3-53): '0001.' / title lines / page
    idx = OrderedDict()
    for p in range(3, FRONT_END + 1):
        L = [l for _, l in body[p]]
        i = 0
        while i < len(L):
            if re.fullmatch(r"\d{4}\.", L[i]):
                no = int(L[i][:4]); j = i + 1; t = []
                while j < len(L) and not (re.fullmatch(r"\d{1,4}", L[j]) and (j + 1 >= len(L) or re.fullmatch(r"\d{4}\.", L[j + 1]))):
                    t.append(L[j]); j += 1
                if j < len(L):
                    idx[no] = {"title": " ".join(t), "page": int(L[j]), "index_page": p}
                i = j + 1
            else:
                i += 1
    assert list(idx) == list(range(1, 1313)), f"clickable index: {len(idx)} entries, not 1..1312 continuous"

    # ---- the stories (pages 54-1243): headings in sequence, metadata, text, tags
    stream = [(p, i, l) for p in range(STORY0, STORY1 + 1) for i, l in body[p]]
    ent = OrderedDict(); cur = None; expect = 1; role = {}      # (p, i) -> (role, entry)
    k = 0
    while k < len(stream):
        p, i, l = stream[k]
        m = re.match(r"^(\d{4})\.\s+(.*)$", l)
        if m and int(m.group(1)) == expect:
            # heading may wrap: take lines until the metadata line ('... | Source PDF pages a-b | ...') within 4 lines
            hl = [m.group(2)]; role[(p, i)] = ("h", expect); j = k + 1; meta = None
            while j < len(stream) and j <= k + 4:
                if "Source PDF pages" in stream[j][2]:
                    meta = stream[j][2]; break
                hl.append(stream[j][2]); role[(stream[j][0], stream[j][1])] = ("h", expect); j += 1
            if meta is None:
                raise SystemExit(f"entry {expect}: no metadata line on page {p}")
            role[(stream[j][0], stream[j][1])] = ("m", expect)
            mm = meta.split("|")
            cur = {"no": expect, "heading": clean(" ".join(hl)), "kind": mm[0].strip(), "found_page": p,
                   "source_pages": (re.search(r"Source PDF pages ([\d\-,–]+)", meta) or [None, ""])[1],
                   "source_title": mm[2].strip() if len(mm) > 2 else "", "meta_extra": "|".join(mm[3:]).strip(), "tags": [], "lines": 0}
            ent[expect] = cur; expect += 1; k = j + 1
            continue
        role[(p, i)] = ("b", cur["no"] if cur else 0)
        k += 1
    assert len(ent) == 1312, f"found {len(ent)} story headings"

    # tags: 'Tags: A | B | C' is always the LAST thing of an entry; it may wrap anywhere (also inside a tag such as 'Mind and' / 'senses'),
    # so everything after the 'Tags:' line up to the next heading is the rest of the tag line
    k = 0
    while k < len(stream):
        p, i, l = stream[k]
        r, no = role[(p, i)]
        if r == "b" and no and l.startswith("Tags:"):
            parts = [l[5:]]; role[(p, i)] = ("t", no); j = k + 1
            while j < len(stream) and role[(stream[j][0], stream[j][1])][1] == no and role[(stream[j][0], stream[j][1])][0] == "b":
                parts.append(stream[j][2]); role[(stream[j][0], stream[j][1])] = ("t", no); j += 1
            ent[no]["tags"] = [t.strip() for t in " ".join(parts).split("|") if t.strip()]
            k = j
        else:
            k += 1

    # ---- end pages: an entry runs until the next heading; if text of the entry stands before the next heading on that page it also owns that page
    order = list(ent)
    on_page = defaultdict(list)             # page -> entries owning any line on it, in order
    for p, i, l in stream:
        no = role[(p, i)][1]
        if no and (not on_page[p] or on_page[p][-1] != no):
            on_page[p].append(no)
    for no in order:
        pages = [p for p, v in on_page.items() if no in v]
        ent[no]["end"] = max(pages)
        ent[no]["first_page"] = min(pages)

    # ---- cross-check titles / pages with the PDF outline and the A-Z index
    outline = {}
    for lvl, title, pg in doc.get_toc():
        m = re.match(r"^(\d{4})\.\s+(.*)$", title)
        if lvl == 2 and m:
            outline[int(m.group(1))] = (clean(m.group(2)), pg)
    az = defaultdict(list)                          # entry -> [(title, page)]
    buf = []; started = False
    for p in range(AZ0, N + 1):
        for _, l in body[p]:
            if not started:
                if l == "A":
                    started = True
                continue
            m = re.fullmatch(r"(p\. \d+ · entry \d{4}(?:; p\. \d+ · entry \d{4})*)", l)
            if m:
                title = " ".join(buf); buf = []
                for pg, no in re.findall(r"p\. (\d+) · entry (\d{4})", l):
                    az[int(no)].append((title, int(pg)))
            elif re.fullmatch(r"[A-Z]", l):
                continue
            else:
                buf.append(l)
    diffs = []
    for no in range(1, 1313):
        t, pg = idx[no]["title"], idx[no]["page"]
        ot, opg = outline.get(no, (None, None))
        at = az.get(no, [(None, None)])
        a_title, a_page = at[0] if at else (None, None)
        flags = []
        if ot is None: flags.append("not in outline")
        else:
            if fold(ot) != fold(t): flags.append("outline title differs")
            if opg != pg: flags.append("outline page differs")
        if not az.get(no): flags.append("not in A-Z index")
        else:
            if not any(fold(x[0]) == fold(t) for x in az[no]): flags.append("A-Z title differs")
            if not any(x[1] == pg for x in az[no]): flags.append("A-Z page differs")
        if flags:
            diffs.append([no, t, ot or "", a_title or "", pg, opg or "", a_page or "", "; ".join(flags)])
    with open(os.path.join(OUT, "pune_title_diffs.csv"), "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f); w.writerow(["entry", "index_title", "outline_title", "az_title", "index_page", "outline_page", "az_page", "differences"]); w.writerows(diffs)

    # ---- structure
    stories = []
    for no in order:
        e = ent[no]; ix = idx[no]
        stories.append({"no": no, "title": ix["title"], "page": ix["page"], "end": e["end"], "tags": e["tags"], "kind": e["kind"],
                        "source_pages": e["source_pages"], "source_title": e["source_title"], "heading": e["heading"],
                        "found_page": e["found_page"], "index_page": ix["index_page"]})
    json.dump({"source": "Stories from the Pune Compilation (PDF supplied by the site owner)", "pages_total": N, "front_pages": [1, FRONT_END],
               "story_pages": [STORY0, STORY1], "index_pages": [TAGIDX0, N], "tag_index_pages": [TAGIDX0, AZ0 - 1], "az_index_pages": [AZ0, N],
               "stories": stories}, open(os.path.join(OUT, "pune_structure.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=0)

    # ---- passages: one per PDF page
    def paragraphs(p):
        """page text as paragraphs: heading, metadata and tag lines each form one; body lines are joined (hyphen at line end kept, no space added)"""
        out = []; cur = []; kind = None
        L = body[p]
        def flush():
            nonlocal cur
            if cur:
                s = ""
                for x in cur:
                    s += x if (s.endswith("-") and not s.endswith(" -")) else ((" " if s else "") + x)
                out.append(s); cur = []
        full = max((len(l) for _, l in L), default=0)
        body_lens = sorted(len(l) for i, l in L if role.get((p, i), ("b",))[0] == "b")
        ref = body_lens[int(len(body_lens) * 0.85)] if body_lens else 0
        prev = None
        for i, l in L:
            r = role.get((p, i), ("b", 0))[0]
            if r != prev or r in ("m",):
                flush()
            cur.append(l); prev = r
            if r == "b" and ref and len(l) < 0.6 * ref and re.search(r"[.?!”’\")]$", l):
                flush(); prev = None
        flush()
        return out

    def ptitle(starts, cont):
        ts = [idx[n]["title"] for n in starts]
        return " · ".join(ts) if ts else (idx[cont[0]]["title"] if cont else "")

    docs = []
    for p in range(1, N + 1):
        part, pp = divmod(p - 1, PART)
        d = {"c": "pune", "t": "", "h": "", "b": "\n\n".join(paragraphs(p)), "pg": f"p. {p}", "entry": 0, "tw": 10,
             "pdf": f"pune-{part}.pdf", "pdfp": pp + 1}
        if p == 1: d["t"], d["h"], d["ni"] = "Pune Stories — cover", "Cover", 1
        elif p == 2: d["t"], d["h"], d["ni"] = "Pune Stories — how to use", "How to use", 1
        elif p <= FRONT_END: d["t"], d["h"], d["ni"] = "Story index", "Story index", 1
        elif p <= STORY1:
            present = on_page[p]
            starts = [n for n in present if ent[n]["found_page"] == p]
            cont = [n for n in present if n not in starts]
            d["t"] = ptitle(starts, cont or present)
            lo, hi = min(present), max(present)
            d["h"] = f"Story {lo:04d}" if lo == hi else f"Stories {lo:04d}-{hi:04d}"
            d["entry"] = lo
            g = []
            for n in present:
                for t in ent[n]["tags"]:
                    if t not in g: g.append(t)
            if g: d["g"] = g
        elif p < AZ0: d["t"], d["h"], d["ni"] = "Topic and tag index", "Topic and tag index", 1
        else: d["t"], d["h"], d["ni"] = "A-Z story title index", "A-Z story title index", 1
        docs.append(d)
    with open(os.path.join(OUT, "pune_docs.jsonl"), "w", encoding="utf-8") as f:
        for d in docs:
            f.write(json.dumps(d, ensure_ascii=False) + "\n")

    # ---- verification report
    print("pages:", N, "| clickable index entries:", len(idx), "(1..1312 continuous) | story headings found in sequence:", len(ent))
    bad = [(no, ent[no]["found_page"], idx[no]["page"]) for no in order if ent[no]["found_page"] != idx[no]["page"]]
    print(f"entry heading found on the page the clickable index gives: {1312 - len(bad)}/1312; differing: {bad[:12]}")
    pt = {p: fold(" ".join(l for _, l in body[p])) for p in range(1, N + 1)}
    mism, ok = [], 0
    for no in order:
        w = sig(idx[no]["title"]); pg = idx[no]["page"]
        here = lambda q: all(x in pt[q] for x in w) if w else True
        if here(pg) or (pg + 1 <= N and here(pg + 1)):
            ok += 1
        else:
            found = next((q for q in range(max(1, pg - 3), min(N, pg + 3) + 1) if here(q)), "")
            mism.append([no, idx[no]["title"], pg, found, ent[no]["heading"][:80]])
    print(f"index title words (first 4 significant) on the stated page or the next: {ok}/1312 = {ok / 13.12:.1f}%  ({len(mism)} not found; the clickable-index titles are descriptive, the stories keep their original, often different, headings)")
    with open(os.path.join(OUT, "pune_mismatches.csv"), "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f); w.writerow(["entry", "index_title", "index_page", "title_words_found_on_page(+-3)", "source_heading_in_text"]); w.writerows(mism)
    print("page number printed on the page == PDF page index: pages without the number in their running head:", nomatch, f"(checked {N - 1} pages)")
    print("pages with empty text:", [d["pg"] for d in docs if not d["b"].strip()][:10], "| empty-text count:", sum(1 for d in docs if not d["b"].strip()))
    tags = Counter(t for e in ent.values() for t in e["tags"])
    print(f"entries with tags: {sum(1 for e in ent.values() if e['tags'])}/1312 | tag vocabulary: {len(tags)} distinct tags | top: {tags.most_common(5)}")
    # tag index (pages 1244-1251): tag label -> entry numbers
    ti = defaultdict(set); lab = None
    for p in range(TAGIDX0, AZ0):
        for _, l in body[p]:
            if re.fullmatch(r"[\d\- ]+", l) and re.search(r"\d{4}", l):
                if lab: ti[lab] |= {int(x) for x in re.findall(r"\d{4}", l)}
            elif l not in ("Topic and tag index",) and not l.startswith("Click an entry") and not l.startswith("related material"):
                lab = l
    mine = defaultdict(set)
    for no, e in ent.items():
        for t in e["tags"]: mine[t].add(no)
    same = sum(1 for t in mine if ti.get(t) == mine[t]); print(f"tag index agreement: {same}/{len(mine)} tags have exactly the same entries as the 'Topic and tag index' ({len(ti)} labels in the index)")
    random.seed(1)
    sample = random.sample(order, 100); agree = sum(1 for no in sample if az.get(no) and any(x[1] == idx[no]["page"] for x in az[no]) and any(fold(x[0]) == fold(idx[no]["title"]) for x in az[no]))
    page_agree = sum(1 for no in sample if az.get(no) and any(x[1] == idx[no]["page"] for x in az[no]))
    allpage = sum(1 for no in order if az.get(no) and any(x[1] == idx[no]["page"] for x in az[no]))
    print(f"A-Z index vs clickable index: sample of 100 -> page agrees {page_agree}/100, title AND page agree {agree}/100; all entries page agrees {allpage}/1312; A-Z entries parsed {sum(len(v) for v in az.values())} for {len(az)} entries")
    print("outline: level-2 story entries:", len(outline), "| differing title or page:", sum(1 for r in diffs if "outline" in r[7]), "| differences written:", len(diffs))
    print("\nstructure sample:", json.dumps(stories[:3], ensure_ascii=False)[:700])
    for p in (54, 72, 1243, 1244, 1252):
        d = docs[p - 1]; print(f"\nsample doc p.{p}:", {k: (v if k != "b" else v[:110] + "…") for k, v in d.items()})


if __name__ == "__main__":
    os.makedirs(OUT, exist_ok=True)
    main()
