"""Śrī Kṛṣṇa Kathāmṛta Bindu, issues 1-632 (the 'Article Collection' PDF) -> one passage per PDF page, plus the issue/article structure.

Source : ~/research/articles-src/article_collection.pdf  (3764 pages; pp. 1-118 cover + article-heading index, pp. 119-3764 the issues)
         argv[1] = another path to the PDF.
Output : build/out/katha_docs.jsonl      one doc per PDF page, line p = PDF page p (3764 lines)
         build/out/katha_structure.json  issues -> articles, built ONLY from the PDF's own issue-by-issue index (pp. 3-61)
         build/out/katha_mismatches.csv  index entries whose title was not found on the stated page / next page
         (page parts: build/katha_pdf_split.py)

Index layout (pp. 3-61, two columns; coordinates from page.get_text('dict')):
  'ISSUE 001' (bold 10.5)   'PDF pp. 119–122 | 2 April 2001' (7.5)   then per article: title line(s) (serif 8.6, may wrap) and, at the
  right edge of the column, the page reference 'p. 119' / 'pp. 123–126' (7.2) whose y is ~2 below the first title line.
  A title with a † is an additional printed heading. Lines of an issue block before the first referenced article (no page reference) are
  the issue's own title (and Sanskrit subtitle) - kept as issue title, not as articles.
  The alphabetical lookup (pp. 62-118: 'Title / ISSUE 117 · p. 583; 206 · pp. 939–942') is only used for a sample cross-check.
Page text: the source text layer has overprinted duplicates (a line 5 times), running heads ('Page — 2', 'www.gopaljiu.org') and, for the
  early issues, the old Balaram font encoding (Çré Räma = Śrī Rāma). Duplicates and running heads are removed, Balaram is converted per issue.
"""
import csv, json, os, re, sys, unicodedata
from collections import Counter, defaultdict

import fitz

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "build", "out")
SRC = next((a for a in sys.argv[1:] if a.endswith(".pdf")), os.path.expanduser("~/research/articles-src/article_collection.pdf"))
IDX_FIRST, IDX_LAST, AZ_FIRST, AZ_LAST = 3, 61, 62, 118
FIRST_CONTENT = 119

BAL = {"ä": "ā", "Ä": "Ā", "é": "ī", "É": "Ī", "ü": "ū", "Ü": "Ū", "å": "ṛ", "Å": "Ṛ", "è": "ṝ", "ì": "ṅ", "Ì": "Ṅ", "ï": "ñ", "Ï": "Ñ", "ö": "ṭ", "Ö": "Ṭ",
       "ò": "ḍ", "Ò": "Ḍ", "ë": "ṇ", "Ë": "Ṇ", "ç": "ś", "Ç": "Ś", "ñ": "ṣ", "Ñ": "Ṣ", "à": "ṁ", "À": "Ṁ", "ù": "ḥ", "Ù": "Ḥ", "ÿ": "ḷ"}
BAL_RE = re.compile("[" + "".join(BAL) + "]")
is_balaram = lambda t: len(re.findall("[äéüåñëçàù]", t)) > 20 and len(re.findall("[āīūṛṣṇśṁḥ]", t)) < 5
debal = lambda t: BAL_RE.sub(lambda m: BAL[m.group()], t)


def fold(s):
    s = unicodedata.normalize("NFKD", s)
    s = "".join(c for c in s if not unicodedata.combining(c)).lower()
    return re.sub(r"[^a-z0-9]+", " ", s).strip()


# ---------------------------------------------------------------- the issue-by-issue index
REF = re.compile(r"^pp?\.\s*(\d+)(?:\s*[–-]\s*(\d+))?$")
HDR = re.compile(r"^ISSUE (\d{3})$")
META = re.compile(r"^PDF pp?\.\s*(\d+)(?:\s*[–-]\s*(\d+))?(?:\s*\|\s*(.+))?$")


def page_lines(page):
    out = []
    for b in page.get_text("dict")["blocks"]:
        if b["type"] != 0:
            continue
        for l in b["lines"]:
            t = "".join(s["text"] for s in l["spans"]).strip()
            if t:
                sp = l["spans"][0]
                out.append({"x": l["bbox"][0], "y": l["bbox"][1], "x1": l["bbox"][2], "size": sp["size"], "font": sp["font"], "t": t})
    return out



NUMRANGE = re.compile(r"^\d+(?:\s*[–-]\s*\d+)?$")


def merge_split_refs(ls):
    """A page range is printed on two lines: 'pp.' at the right edge and the numbers ('1235–1238') on the line below it.
    Join them into one reference line (at the y of 'pp.')."""
    out, skip = [], set()
    for k, l in enumerate(ls):
        if id(l) in skip:
            continue
        if l["t"] in ("pp.", "p.") and l["size"] < 8:
            nxt = next((m for m in ls if id(m) not in skip and m is not l and m["size"] < 8 and NUMRANGE.match(m["t"]) and 6 <= m["y"] - l["y"] <= 18 and abs(m["x1"] - l["x1"]) < 60), None)
            if nxt is not None:
                skip.add(id(nxt))
                out.append({**l, "t": f"{l['t']} {nxt['t']}"})
                continue
        out.append(l)
    return out


def parse_issue_index(doc):
    """-> issues dict no -> {start,end,date,title_lines:[...],articles:[{title,page,end,extra,y,ref}]}"""
    issues, order, cur = {}, [], None
    for pn in range(IDX_FIRST, IDX_LAST + 1):
        lines = [l for l in page_lines(doc[pn - 1]) if 50 < l["y"] < 800]
        for col in (0, 1):
            cl = sorted([l for l in lines if (l["x"] < 300) == (col == 0)], key=lambda l: (l["y"], l["x"]))
            # segments of one issue (a column can start with the tail of the previous column's issue)
            seg = []   # (issue no or None, [lines])
            for l in cl:
                m = HDR.match(l["t"])
                if m and "Bold" in l["font"]:
                    seg.append((int(m.group(1)), []))
                else:
                    if not seg:
                        seg.append((None, []))
                    seg[-1][1].append(l)
            for no, ls in seg:
                if no is None:
                    no = cur
                    if no is None:
                        continue
                else:
                    cur = no
                    if no not in issues:
                        issues[no] = {"no": no, "start": None, "end": None, "date": "", "title_lines": [], "articles": []}
                        order.append(no)
                iss = issues[no]
                ls = merge_split_refs(ls)
                refs = [l for l in ls if REF.match(l["t"]) and l["size"] < 8 and l["x"] > 200 and "Bold" not in l["font"] and l["font"].startswith("DejaVu")]
                for l in ls:
                    m = META.match(l["t"])
                    if m:
                        iss["start"], iss["end"] = int(m.group(1)), int(m.group(2) or m.group(1))
                        iss["date"] = (m.group(3) or "").strip()
                titles = [l for l in ls if l not in refs and not META.match(l["t"]) and l["size"] > 8]
                # a title line that has a reference ~2pt below its top starts an article; the others are wrapped lines of the previous
                # title (or, before the first article, the issue's own title lines)
                ent, lead = [], []
                used = set()
                for l in titles:
                    r = next((r for r in refs if id(r) not in used and abs(r["y"] - l["y"] - 2) <= 3.5 and abs(r["y"] - l["y"]) < 6), None)
                    if r is not None:
                        used.add(id(r))
                        ent.append({"lines": [l["t"]], "ref": r["t"], "y": l["y"]})
                    elif ent:
                        ent[-1]["lines"].append(l["t"])
                    else:
                        lead.append(l["t"])
                iss["title_lines"].extend(lead)
                for e in ent:
                    t = re.sub(r"\s+", " ", " ".join(e["lines"])).strip()
                    t = re.sub(r"(\w)- (\w)", lambda m: m.group(0), t)
                    extra = t.endswith("†")
                    t = t.rstrip("† ").strip()
                    m = REF.match(e["ref"])
                    iss["articles"].append({"title": t, "page": int(m.group(1)), "end": int(m.group(2)) if m.group(2) else None, "extra": extra, "index_page": pn})
    return issues, order


# ---------------------------------------------------------------- page text
RUN = [re.compile(p, re.I) for p in (r"^page\s*[—–-]\s*\d+$", r"^issue [a-z\- ]+,?\s*page\s*[—–-]\s*\d+$", r"^www\.gopaljiu\.org$", r"^sri krishna kathamrita\s*$", r"^bindu$",
                                     r"^[ \d]*$", r"^श्रीकृष्णकथामृत\s*बिन्दु$", r"^(sri )?krishna kathamrita bindu$")]


HEAD_TOK = set("issue page bindu sri krishna kathamrita one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen "
               "nineteen twenty thirty forty fifty sixty seventy eighty ninety hundred thousand and no".split()) | {str(i) for i in range(0, 700)}


def clean_lines(ls, edge):
    """one block's lines: overprinted duplicates, pure punctuation, garbled legacy-font lines and (at the page edge) running-head fragments removed"""
    out, seen = [], set()
    keys = [fold(x) for x in ls]
    overprinted = len([k for k in keys if k]) > len({k for k in keys if k})        # the block contains a line more than once (text drawn several times)
    for x, k in zip(ls, keys):
        if not k or re.match(r"^(https?://)?www\.gopaljiu\.org/?$", x.strip(), re.I):
            continue                                   # '•', '·', '··', the site URL
        if len(k) > 3 and k in seen:
            continue
        # overprinted text is often partly shifted: 'Janaka Maharaja V' / 'isits Hell' next to the full line -> drop the fragments
        if overprinted and any(k != o and k in o for o in keys if o):
            continue
        seen.add(k)
        if garbled(x):
            continue
        if edge:
            toks = k.split()
            if all(t in HEAD_TOK for t in toks) or any(r.match(x) for r in RUN) or re.match(r"^,?\s*page\s*[—–-]\s*\d+$", x, re.I):
                continue
        out.append(x)
    return out


def page_blocks(page, bal):
    """[(y0, y1, text)] paragraph blocks of the page: duplicates and running heads removed; verse-like blocks keep their line breaks"""
    res, seen = [], []
    h = page.rect.height
    for b in page.get_text("blocks"):
        if b[6] != 0:
            continue
        ls = [re.sub(r"\s+", " ", x).strip() for x in b[4].split("\n")]
        if bal:
            ls = [debal(x) for x in ls]
        ls = clean_lines([x for x in ls if x], b[1] < 70 or b[3] > h - 55)
        if not ls:
            continue
        key = fold(" ".join(ls))
        if len(key) > 3 and key in seen[-25:]:
            continue
        seen.append(key)
        avg = sum(len(x) for x in ls) / len(ls)
        verse = len(ls) >= 2 and avg < 48 and not any(x.endswith("-") for x in ls)
        txt = "\n".join(ls) if verse else re.sub(r"(\w)- (\w)", r"\1\2", " ".join(ls))
        res.append((b[1], b[3], txt))
    return res


def garbled(t):
    ws = t.split()
    return len(ws) >= 2 and sum(1 for w in ws if re.search(r"[a-z][A-Z]|[$\"{}+@#\\<>~^*\[\]]", w)) / len(ws) >= 0.5


def main():
    doc = fitz.open(SRC)
    N = doc.page_count
    os.makedirs(OUT, exist_ok=True)
    issues, order = parse_issue_index(doc)
    nums = sorted(issues)
    missing = [n for n in range(1, 633) if n not in issues]
    print(f"issues found {len(nums)} (missing {missing[:20]}); first {nums[:3]} last {nums[-2:]}")
    # outline: 'Issue NNN — title' at the issue's first page
    otitle = {}
    for lv, t, pg in doc.get_toc():
        m = re.match(r"^Issue (\d{3}) — (.+)$", t)
        if lv == 2 and m:
            otitle[int(m.group(1))] = m.group(2).strip()
    # contiguity of the issue ranges
    prev = FIRST_CONTENT - 1; gaps = []
    for n in nums:
        i = issues[n]
        if i["start"] != prev + 1:
            gaps.append((n, prev + 1, i["start"]))
        prev = i["end"]
    print("range gaps:", gaps[:10], "last end", prev, "of", N)
    # article ends
    for n in nums:
        i = issues[n]
        pages = sorted({a["page"] for a in i["articles"]})
        for a in i["articles"]:
            if a["end"]:
                continue
            nxt = [p for p in pages if p > a["page"]]
            a["end"] = (nxt[0] - 1) if nxt else i["end"]
            a["end"] = max(a["end"], a["page"])
        i["title"] = otitle.get(n) or " ".join(i["title_lines"]).strip()
    # page -> issue
    page_issue = {}
    for n in nums:
        i = issues[n]
        for p in range(i["start"], i["end"] + 1):
            page_issue[p] = n
    # Balaram per issue
    bal = {}
    for n in nums:
        i = issues[n]
        sample = " ".join(doc[p - 1].get_text() for p in range(i["start"], min(i["end"], i["start"] + 3) + 1))
        bal[n] = is_balaram(sample)
    # running heads: blocks near the top / bottom repeated through the issue
    docs = []
    heads_removed = 0
    for p in range(1, N + 1):
        page = doc[p - 1]
        n = page_issue.get(p, 0)
        blocks = page_blocks(page, bal.get(n, False))
        h = page.rect.height
        keep = []
        for y0, y1, t in blocks:
            edge = y0 < 70 or y1 > h - 55
            if edge and any(r.match(t) for r in RUN):
                heads_removed += 1
                continue
            if garbled(t):
                continue
            keep.append(t)
        body = "\n\n".join(keep)
        if p < FIRST_CONTENT:
            title = "Collection cover" if p == 1 else "Article-heading index"
            hh = title
            d = {"c": "katha", "t": title, "h": hh, "b": body, "pg": f"p. {p}", "issue": 0, "tw": 10, "ni": 1}
        else:
            i = issues[n]
            starts = [a["title"] for a in i["articles"] if a["page"] == p]
            if starts:
                title = " · ".join(dict.fromkeys(starts))
            else:
                cont = [a for a in i["articles"] if a["page"] < p <= a["end"]]
                if cont:
                    cont.sort(key=lambda a: -a["page"])
                    title = cont[0]["title"]
                else:
                    title = i["title"] or (i["articles"][0]["title"] if i["articles"] else f"Issue {n:03d}")
            d = {"c": "katha", "t": title, "h": f"Issue {n:03d}" + (f" · {i['date']}" if i["date"] else ""), "b": body, "pg": f"p. {p}", "issue": n, "tw": 10}
        k = (p - 1) // 50
        d["pdf"] = f"katha-{k}.pdf"
        d["pdfp"] = (p - 1) % 50 + 1
        docs.append(d)
    with open(f"{OUT}/katha_docs.jsonl", "w", encoding="utf-8") as f:
        for d in docs:
            f.write(json.dumps(d, ensure_ascii=False) + "\n")
    print(f"docs {len(docs)}; running heads removed {heads_removed}; empty pages {sum(1 for d in docs if len(d['b']) < 20)}; Balaram issues {sum(bal.values())}")
    # structure
    S = {"pages_total": N, "index_pages": [1, IDX_LAST if False else AZ_LAST], "first_content_page": FIRST_CONTENT,
         "issues": [{"no": n, "date": issues[n]["date"], "title": issues[n]["title"], "start": issues[n]["start"], "end": issues[n]["end"],
                     "articles": [{"title": a["title"], "page": a["page"], "end": a["end"], "extra": a["extra"]} for a in issues[n]["articles"]]} for n in nums]}
    json.dump(S, open(f"{OUT}/katha_structure.json", "w", encoding="utf-8"), ensure_ascii=False, separators=(",", ":"))
    # verification: title found on its page or the next
    ptxt = {}

    def ptext(p):
        if p not in ptxt and 1 <= p <= N:
            n = page_issue.get(p, 0)
            raw = doc[p - 1].get_text()
            ptxt[p] = fold(debal(raw) if bal.get(n) else raw)
        return ptxt.get(p, "")
    sig = lambda t: [w for w in fold(t).split() if len(w) > 2][:4]
    total = ok = 0; bad = []
    for n in nums:
        for a in issues[n]["articles"]:
            total += 1
            ws = sig(a["title"])
            if not ws:
                ok += 1; continue
            found = lambda p: all(w in ptext(p) for w in ws)
            if found(a["page"]) or found(a["page"] + 1):
                ok += 1
            else:
                near = next((p for p in sorted(range(a["page"] - 3, a["page"] + 4), key=lambda q: abs(q - a["page"])) if 1 <= p <= N and found(p)), "")
                bad.append((n, a["title"], a["page"], near, a["index_page"]))
    with open(f"{OUT}/katha_mismatches.csv", "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f); w.writerow(["issue", "title", "index_page_ref", "found_on_page_within_3", "index_pdf_page"]); w.writerows(bad)
    print(f"articles {total}; title found on stated page or next: {ok} ({100*ok/total:.1f}%); mismatches {len(bad)} (found within ±3: {sum(1 for b in bad if b[3])})")
    st = 0; stbad = []
    for n in nums:
        i = issues[n]; t = ptext(i["start"]); first = i["articles"][0]["title"] if i["articles"] else ""
        if f"issue {n}" in t or re.search(rf"\bno\.?\s*{n}\b", t) or (first and all(w in t for w in sig(first))):
            st += 1
        else:
            stbad.append(n)
    print(f"issue starts with 'Issue N' / 'No. N' or first heading on the start page: {st}/{len(nums)}; not: {stbad[:20]}")
    cnt = [len(issues[n]["articles"]) for n in nums]
    print(f"articles per issue: min {min(cnt)} max {max(cnt)} mean {sum(cnt)/len(cnt):.1f}; issues with 0 articles: {[n for n in nums if not issues[n]['articles']][:20]}")
    return issues


if __name__ == "__main__" and "--az" not in sys.argv:
    main()


def check_az():
    """Cross-check of the alphabetical lookup (pp. 62-118) against the issue-by-issue index (report only)"""
    doc = fitz.open(SRC)
    S = json.load(open(f"{OUT}/katha_structure.json", encoding="utf-8"))
    by = {i["no"]: i for i in S["issues"]}
    rows = []
    for pn in range(AZ_FIRST, AZ_LAST + 1):
        ls = [l for l in page_lines(doc[pn - 1]) if 50 < l["y"] < 800]
        for col in (0, 1):
            cl = sorted([l for l in ls if (l["x"] < 300) == (col == 0)], key=lambda l: l["y"])
            title = []
            for l in cl:
                if re.match(r"^ISSUE \d{3} ·", l["t"]):
                    rows.append((" ".join(title), l["t"], pn)); title = []
                elif l["size"] > 8:
                    title.append(l["t"])
    tot = ok = 0; bad = []
    for t, refs, pn in rows:
        t0 = re.sub(r"\s*†\s*$", "", re.sub(r"\s+", " ", t)).strip()
        for m in re.finditer(r"(?:ISSUE )?(\d{3}) · pp?\.\s*(\d+)", refs):
            tot += 1
            iss = by.get(int(m.group(1)))
            if iss and any(fold(a["title"]) == fold(t0) and a["page"] == int(m.group(2)) for a in iss["articles"]):
                ok += 1
            else:
                bad.append((t0, refs, pn))
    print(f"A-Z lookup: {len(rows)} headings, {tot} (issue, page) references; agree with the issue-by-issue index: {ok} ({100*ok/max(1,tot):.1f}%)")
    for b in bad[:8]:
        print("   differs:", b)
    return bad


if __name__ == "__main__" and "--az" in sys.argv:
    check_az()
