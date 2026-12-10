"""Śrī Caitanya-maṅgala (Locana Dāsa) -> documents + navigation structure.

Sources (override with env CM_PDF / CM_GUIDE):
  ~/Downloads/Caitanya Mangala.pdf                       245 pages, English prose, no verse numbers, no printed page numbers
  ~/Downloads/Chaitanya_Mangala_Chapter_Theme_Sequence.pdf  guide: 28 chapters, 190 subtopics, source pages = PDF pages

Output
  build/out/cm_docs.jsonl      one document per PDF page (245)
  build/out/cm_structure.json  khanda > chapter > subtopic, with start/end PDF pages and, where it could be found, the character
                               position inside the page text (`pos`); per-page list of the subtopics active on it (`pages`)
  site/pdf/cm-<k>.pdf          50-page parts (build/cm_pdf_split.py)
Run:  python3 build/cm_ingest.py
"""
import json
import math
import os
import re
import sys
import unicodedata
from collections import Counter

import fitz

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
OUT = os.path.join(HERE, "out")
PDF = os.environ.get("CM_PDF", os.path.expanduser("~/Downloads/Caitanya Mangala.pdf"))
GUIDE = os.environ.get("CM_GUIDE", os.path.expanduser("~/Downloads/Chaitanya_Mangala_Chapter_Theme_Sequence.pdf"))

KHANDAS = [("sutra", "Sūtra-khaṇḍa", "Sutra"), ("adi", "Ādi-khaṇḍa", "Adi"), ("madhya", "Madhya-khaṇḍa", "Madhya"), ("sesa", "Śeṣa-khaṇḍa", "Sesa")]
CREDIT = "Śrī Caitanya-maṅgala by Locana Dāsa Ṭhākura, English translation (Folio Archives PDF supplied by the user; preface signed Mahanidhi Swami)"
TITLE_SHORT = {"sutra": "Sūtra", "adi": "Ādi", "madhya": "Madhya", "sesa": "Śeṣa"}


# ------------------------------------------------------------------------------------------------ the guide
def parse_guide():
    g = fitz.open(GUIDE)
    # chapter index (pages 2-3): khanda heading, then number / title / 'a-b' triples
    idx = []
    for pn in (1, 2):
        ls = [l.strip() for l in g[pn].get_text().split("\n") if l.strip()]
        kh = None
        i = 0
        while i < len(ls):
            m = re.match(r"^(Sutra|Adi|Madhya|Sesa)-khanda$", ls[i])
            if m:
                kh = m.group(1).lower(); i += 1; continue
            if kh and re.fullmatch(r"\d+", ls[i]) and i + 2 < len(ls):
                j = i + 1; title = []
                while j < len(ls) and not re.fullmatch(r"\d+(?:-\d+)?", ls[j]):
                    title.append(ls[j]); j += 1
                if j < len(ls):
                    a, _, b = ls[j].partition("-")
                    idx.append({"kh": kh, "no": int(ls[i]), "title": " ".join(title), "start": int(a), "end": int(b or a)})
                    i = j + 1; continue
            i += 1
    chapters = []
    for pn in range(3, g.page_count):
        t = g[pn].get_text()
        m = re.search(r"^(SUTRA|ADI|MADHYA|SESA)-KHANDA / CHAPTER (\d+)$", t, re.M)
        if not m:
            continue
        kh, no = m.group(1).lower(), int(m.group(2))
        ls = [l.strip() for l in t.split("\n") if l.strip()]
        sp = next(i for i, l in enumerate(ls) if l.startswith("Source PDF pages"))
        a, b = re.match(r"Source PDF pages (\d+)-(\d+)", ls[sp]).groups()
        gap = ""
        if sp + 1 < len(ls) and ls[sp + 1].startswith("Source gap"):
            k = sp + 1; parts = []
            while k < len(ls) and ls[k] != "STEP":
                parts.append(ls[k]); k += 1
            gap = " ".join(parts)
        i0 = ls.index("SOURCE PP.") + 1
        subs = []; i = i0
        while i < len(ls) and not ls[i].startswith("Theme labels"):
            if re.fullmatch(r"\d\d", ls[i]):
                n = int(ls[i]); j = i + 1; title = []
                while j < len(ls) and not re.fullmatch(r"\d+(?:-\d+)?", ls[j]):
                    title.append(ls[j]); j += 1
                x, _, y = ls[j].partition("-")
                subs.append({"no": n, "title": " ".join(title), "start": int(x), "end": int(y or x)})
                i = j + 1
            else:
                i += 1
        ent = next(e for e in idx if e["kh"] == kh and e["no"] == no)
        title = ent["title"]; editorial = "[editorial title]" in title
        chapters.append({"kh": kh, "no": no, "key": f"{kh}-{no}", "title": title.replace(" [editorial title]", ""), "editorial": editorial,
                         "start": int(a), "end": int(b), "gap": gap, "subtopics": subs, "index_range": [ent["start"], ent["end"]]})
    return chapters


# ------------------------------------------------------------------------------------------------ page text
FIXES = [
    (re.compile(r"\bof(?=(?:prerna|prema|prem[a-z]*|jnana)\b)"), "of ", "ofprema -> of prema"),
    (re.compile(r"\b(I|you|we|they|he|she|it|that|who|there|let|don|won|can|didn|isn|aren|wasn|couldn|wouldn|shouldn)\s*['’]\s*(ll|11|ve|re|d|m|t|s)\b"),
     lambda m: m.group(1) + "'" + ("ll" if m.group(2) == "11" else m.group(2)), "contraction spacing (I' ve -> I've)"),
]
fixcount = Counter()


def tidy(s):
    for rx, rep, name in FIXES:
        s, n = rx.subn(rep, s)
        fixcount[name] += n
    return re.sub(r"[ \t]{2,}", " ", s).strip()


HEAD_CH = re.compile(r"^Chapter \d+$")
HEAD_KH = re.compile(r"^(Sutra|Adi|Madhya|Sesa)-khanda\.?$")
GAP_MARK = re.compile(r"(?i)text missing|text before missing|end of the chapter is missing|missing\.\.")
ENDP = re.compile(r"[.!?][\"'”’)\]]?$|[,;:]$")


def page_paragraphs(raw, first_page_flag=False):
    """-> list of {text, kind: p|h|gap, cont}. Headings are one paragraph per line."""
    lines = [l.rstrip() for l in raw.split("\n")]
    lines = [l for l in lines if l.strip() != "Folio Archives"]
    blocks = []; cur = None
    for l in lines:
        s = l.strip()
        if not s or s == "'":
            if cur: blocks.append(cur); cur = None
            continue
        indent = len(l) - len(l.lstrip(" "))
        if indent >= 3:
            if cur: blocks.append(cur)
            cur = {"lines": [s], "ind": True}
        elif cur is None:
            cur = {"lines": [s], "ind": False}
        else:
            cur["lines"].append(s)
    if cur: blocks.append(cur)
    out = []
    for bi, bl in enumerate(blocks):
        ls = bl["lines"]
        pat = any(HEAD_CH.match(x) or HEAD_KH.match(x) for x in ls)
        marker = any(GAP_MARK.search(x) for x in ls) and sum(len(x) for x in ls) < 120
        short = (len(ls) <= 3 and sum(len(x) for x in ls) <= 130 and not ENDP.search(ls[-1])) or (pat and len(ls) <= 5 and sum(len(x) for x in ls) <= 220)
        if marker:
            for x in ls: out.append({"text": x, "kind": "gap"})
        elif not bl["ind"] and short and (bi > 0 or pat) and (pat or len(ls) <= 2 or True):
            for x in ls: out.append({"text": tidy(x), "kind": "h"})
        else:
            t = ""
            for x in ls:
                t = x if not t else (t + x if t.endswith("-") else t + " " + x)
            out.append({"text": tidy(t), "kind": "p", "cont": bi == 0 and not bl["ind"]})
    return out


# ------------------------------------------------------------------------------------------------ matching a subtopic to a paragraph
STOP = set("""the and with from that this his her their into upon over under about after before while when where which what who whom whose
again also been being both each more most other some such than then them they these those through very were will would your have has had for are was but not
lord sri his him she he its our out can may might shall should could does did done""".split())


def toks(s):
    s = unicodedata.normalize("NFKD", s).lower()
    out = []
    for w in re.findall(r"[a-z]+", s):
        if len(w) >= 4 and w not in STOP:
            out.append(w[:5] if len(w) > 5 else (w[:-1] if w.endswith("s") and len(w) > 4 else w))
    return out


def main():
    os.makedirs(OUT, exist_ok=True)
    chapters = parse_guide()
    nsub = sum(len(c["subtopics"]) for c in chapters)
    print(f"guide: {len(chapters)} chapters, {nsub} subtopics")

    d = fitz.open(PDF)
    N = d.page_count
    pages = []                                 # per PDF page: list of paragraphs
    for i in range(N):
        pages.append(page_paragraphs(d[i].get_text()))

    # ---- chapter headings in the book (khanda heading + 'Chapter N' [+ title paragraphs])
    heads = []                                 # {kh, no, page, idx (paragraph index of the block start), title_book}
    cur_kh = None
    for pi, ps in enumerate(pages):
        k = 0
        while k < len(ps):
            p = ps[k]
            if p["kind"] == "h" and HEAD_KH.match(p["text"]):
                cur_kh = HEAD_KH.match(p["text"]).group(1).lower(); khidx = k
                k += 1; continue
            if p["kind"] == "h" and HEAD_CH.match(p["text"]) and cur_kh:
                no = int(p["text"].split()[1])
                start = k
                if k > 0 and ps[k - 1]["kind"] == "h" and HEAD_KH.match(ps[k - 1]["text"]):
                    start = k - 1
                titles = []
                j = k + 1
                while j < len(ps) and ps[j]["kind"] == "h" and not HEAD_CH.match(ps[j]["text"]) and not HEAD_KH.match(ps[j]["text"]):
                    titles.append(ps[j]["text"]); j += 1
                heads.append({"kh": cur_kh, "no": no, "page": pi + 1, "idx": start, "chidx": k, "titles": titles})
            k += 1

    # ---- cleaned page text and character offsets
    texts, offs = [], []
    for ps in pages:
        o = []; pos = 0; parts = []
        for p in ps:
            o.append(pos); parts.append(p["text"]); pos += len(p["text"]) + 2
        texts.append("\n\n".join(parts)); offs.append(o)

    # ---- verification of the guide's chapter starts against the book
    verification = []
    byk = {(h["kh"], h["no"]): h for h in heads}
    for c in chapters:
        h = byk.get((c["kh"], c["no"]))
        row = {"chapter": c["key"], "guide_start": c["start"], "book_heading_page": h["page"] if h else None,
               "guide_title": c["title"], "book_title": " / ".join(h["titles"]) if h else None}
        row["ok_start"] = bool(h) and h["page"] == c["start"]
        if h and h["titles"]:
            a = set(toks(c["title"])); b = set(toks(" ".join(h["titles"])))
            row["title_overlap"] = round(len(a & b) / max(1, len(a)), 2)
        else:
            row["title_overlap"] = None
        verification.append(row)
        c["_head"] = h

    # ---- subtopic order sanity (guide ranges must follow each other)
    anomalies = []
    seq = [(c, s) for c in chapters for s in c["subtopics"]]
    for (c1, s1), (c2, s2) in zip(seq, seq[1:]):
        if s2["start"] < s1["start"] or s2["start"] > s1["end"] + 1 or s1["end"] < s1["start"]:
            anomalies.append(f"{c1['key']}#{s1['no']} {s1['start']}-{s1['end']} -> {c2['key']}#{s2['no']} {s2['start']}-{s2['end']}")
    for c in chapters:
        if c["subtopics"] and (c["subtopics"][0]["start"] != c["start"] or c["subtopics"][-1]["end"] != c["end"]):
            anomalies.append(f"{c['key']} subtopics {c['subtopics'][0]['start']}..{c['subtopics'][-1]['end']} vs chapter {c['start']}-{c['end']}")

    # ---- idf over every paragraph of the book
    df = Counter()
    allp = 0
    for ps in pages:
        for p in ps:
            if p["kind"] == "p":
                allp += 1
                for t in set(toks(p["text"])): df[t] += 1
    idf = lambda t: math.log((allp + 1) / (df.get(t, 0) + 1)) + 0.1

    def score(title, para):
        tt = toks(title); pt = set(toks(para))
        if not tt: return 0.0
        num = den = 0.0
        for t in tt:
            w = idf(t); den += w
            if t in pt:
                num += w
        return num / den

    # ---- positions: global order of subtopics, each placed on its start page
    for ci, c in enumerate(chapters):
        for s in c["subtopics"]:
            s["pos"] = None; s["conf"] = "page"; s["guess"] = None; s["how"] = "page only"
    byp = {}
    for ci, c in enumerate(chapters):
        for si, s in enumerate(c["subtopics"]):
            byp.setdefault(s["start"], []).append((ci, si))
    order = [(ci, si) for ci, c in enumerate(chapters) for si in range(len(c["subtopics"]))]
    prev_of = {b: a for a, b in zip(order, order[1:])}
    method_log = []
    for pg in sorted(byp):
        ps = pages[pg - 1]; of = offs[pg - 1]
        items = byp[pg]
        isch = lambda j: HEAD_CH.match(ps[j]["text"]) or HEAD_KH.match(ps[j]["text"])
        cands = [j for j, p_ in enumerate(ps) if p_["kind"] in ("p", "h") and not isch(j)]
        chap_here = [(h["idx"], h["chidx"], (h["kh"], h["no"])) for h in heads if h["page"] == pg]
        cidx = {(c["kh"], c["no"]): n for n, c in enumerate(chapters)}
        placed = []
        for (ci, si) in items:
            c = chapters[ci]
            fixed = None
            if si == 0 and c["_head"] and c["_head"]["page"] == pg:
                fixed = c["_head"]["idx"]
            elif si == 0 and c["start"] == pg:
                fixed = -2
            else:
                pv = prev_of.get((ci, si))
                if pv and chapters[pv[0]]["subtopics"][pv[1]]["end"] < pg:
                    fixed = -1
            placed.append(((ci, si), fixed))

        def window(it):
            ci, si = it
            pv = prev_of.get(it)
            lo = 1 if (pv and chapters[pv[0]]["subtopics"][pv[1]]["end"] >= pg) else 0
            hi = len(ps)
            for hidx, chidx, key in chap_here:
                if (chapters[ci]["kh"], chapters[ci]["no"]) == key:
                    lo = max(lo, chidx + 1)
                elif ci < cidx[key]:
                    hi = min(hi, hidx)
                else:
                    lo = max(lo, chidx + 1)
            return lo, hi

        def cand_score(title, j):
            tx = ps[j]["text"]
            base = score(title, tx)
            if ps[j]["kind"] == "h":
                return min(1.0, base * 1.6), "h"
            nxt = ps[j + 1]["text"] if j + 1 < len(ps) and ps[j + 1]["kind"] == "p" else ""
            w = 0.9 * score(title, tx + " " + nxt) if nxt else 0.0
            return max(base, w), "p"

        opts = []
        for it, f in placed:
            ci, si = it; st = chapters[ci]["subtopics"][si]
            if f is not None and f >= 0:
                opts.append([(f, 5.0, "fixed")])
            elif f == -1:
                opts.append([(-1, 5.0, "top")])
            elif f == -2:
                opts.append([(None, 0.0, "page")])
            else:
                lo, hi = window(it)
                o = [(None, 0.0, "none")]
                for j in cands:
                    if lo <= j < hi:
                        sc, kind = cand_score(st["title"], j)
                        if sc >= 0.3:
                            o.append((j, sc, kind))
                opts.append(o)
        best = {-5: (0.0, [])}
        for o in opts:
            nb = {}
            for last, (val, ch) in best.items():
                for op in o:
                    j, sc = op[0], op[1]
                    if j is None:
                        key, v = last, val
                    elif j == -1:
                        key, v = -1, val + 0.1
                    else:
                        if j <= last and last >= 0: continue
                        key, v = j, val + sc
                    if key not in nb or v > nb[key][0]:
                        nb[key] = (v, ch + [op])
            best = nb or {l: (v, c_ + [(None, 0.0, "none")]) for l, (v, c_) in best.items()}
        choice = max(best.values(), key=lambda x: x[0])[1]
        res = []
        for (it, f), op in zip(placed, choice):
            ci, si = it; st = chapters[ci]["subtopics"][si]; j = op[0]
            if op[2] == "fixed":
                st["pos"], st["conf"], st["how"] = of[j], "heading", "chapter heading"; res.append(j)
            elif op[2] == "top":
                st["pos"], st["conf"], st["how"] = 0, "exact", "top of page"; res.append(0)
            elif j is not None:
                sc, kind = op[1], op[2]
                if kind == "h" and sc >= 0.3:
                    st["pos"], st["conf"], st["how"] = of[j], "heading", f"matches heading '{ps[j]['text']}' ({sc:.2f})"; res.append(j)
                elif j >= 1 and ps[j - 1]["kind"] == "h" and not isch(j - 1) and score(st["title"], ps[j - 1]["text"]) >= 0.2:
                    st["pos"], st["conf"], st["how"] = of[j - 1], "heading", f"heading '{ps[j-1]['text']}' before matching paragraph ({sc:.2f})"; res.append(j - 1)
                elif sc >= 0.45:
                    st["pos"], st["conf"], st["how"] = of[j], "exact", f"paragraph text match {sc:.2f}"; res.append(j)
                else:
                    st["guess"], st["how"] = of[j], f"weak match {sc:.2f}"; res.append(None)
            else:
                res.append(None)
        # heading-order fallback: a run of unplaced themes between two anchors with exactly as many book headings as themes
        k = 0
        while k < len(placed):
            if res[k] is None and placed[k][1] is None:
                k2 = k
                while k2 + 1 < len(placed) and res[k2 + 1] is None and placed[k2 + 1][1] is None: k2 += 1
                run = placed[k:k2 + 1]
                lo = max([r for r in res[:k] if r is not None] + [-1])
                hi_ = min([r for r in res[k2 + 1:] if r is not None] + [len(ps)])
                lo_w = max(window(run[0][0])[0] - 1, lo)
                hi_w = min(window(run[-1][0])[1], hi_)
                hs = [j for j in range(lo_w + 1, hi_w) if ps[j]["kind"] == "h" and not isch(j) and not GAP_MARK.search(ps[j]["text"])]
                if len(hs) == len(run):
                    for (it, f), j in zip(run, hs):
                        st = chapters[it[0]]["subtopics"][it[1]]
                        st["pos"], st["conf"], st["how"] = of[j], "heading", f"heading in order '{ps[j]['text']}' (as many headings as themes)"
                        res[placed.index((it, f))] = j
                k = k2 + 1
            else:
                k += 1
        for (it, f), r in zip(placed, res):
            st = chapters[it[0]]["subtopics"][it[1]]
            method_log.append((pg, chapters[it[0]]["key"], st["no"], st["conf"], st["pos"], st["how"]))
    # unplaced subtopics: pos null, conf page
    for c in chapters:
        for st in c["subtopics"]:
            st["conf"] = st["conf"] if st["pos"] is not None else "page"

    # ---- gaps
    gaps = []
    for pi, ps in enumerate(pages):
        for k, p in enumerate(ps):
            if p["kind"] == "gap":
                gaps.append({"page": pi + 1, "pos": offs[pi][k], "marker": p["text"]})
    gap_notes = [
        {"page": 48, "note": "End of Sūtra chapter 2 is missing in the source, and the opening of Ādi chapter 1 (marked 'TEXT BEFORE MISSING'); the text resumes mid-account. The title of Ādi 1 is editorial."},
        {"page": 188, "note": "Text is missing in the source during the sannyāsa account ('Text missing.... page 220, 221' — printed pages of the original edition). Not reconstructed."},
    ]
    for gn in gap_notes:
        gn["markers"] = [g for g in gaps if g["page"] == gn["page"]]

    # ---- active subtopics per page
    flat = []                                                  # global order with (page, pos)
    for c in chapters:
        for s in c["subtopics"]:
            flat.append((c, s))
    active = {}
    for i, (c, s) in enumerate(flat):
        nxt = flat[i + 1][1] if i + 1 < len(flat) else None
        last_page = nxt["start"] if nxt else s["end"]
        if nxt and nxt["start"] == s["start"]:
            pass
        for pg in range(s["start"], max(last_page, s["end"]) + 1):
            if nxt and pg > nxt["start"]:
                break
            ent = {"ch": c["key"], "sub": s["no"],
                   "from_prev": pg > s["start"], "from_pos": 0 if pg > s["start"] else s["pos"],
                   "to_next": True, "to_pos": None}
            if nxt and pg == nxt["start"]:
                ent["to_next"] = False; ent["to_pos"] = nxt["pos"]
            elif not nxt and pg == s["end"]:
                ent["to_next"] = False; ent["to_pos"] = None
            elif pg == s["end"] and (not nxt or nxt["start"] > pg):
                ent["to_next"] = False; ent["to_pos"] = None          # ends at the end of this page's text
            active.setdefault(pg, []).append(ent)
    for pg, lst in active.items():
        for e in lst:       # false when a boundary on this page is only known to the page (no character position)
            e["pos_known"] = (e["from_prev"] or e["from_pos"] is not None) and (e["to_next"] or e["to_pos"] is not None or e is lst[-1] and not any(
                x for x in [] ))
        # an entry that ends on this page at the end of the text (last one) is known; others need a to_pos
        for e in lst[:-1]:
            if not e["to_next"] and e["to_pos"] is None:
                e["pos_known"] = False
    # chapter positions
    for c in chapters:
        h = c["_head"]
        c["pos"] = offs[h["page"] - 1][h["idx"]] if h else None

    # ---- khanda/chapter in force at the top of each page, documents
    ch_by_page = []
    cur = None
    starts_at_top = {h["page"]: h for h in heads if h["idx"] == 0}
    chap_lookup = {(c["kh"], c["no"]): c for c in chapters}
    hp = {}
    for h in heads: hp.setdefault(h["page"], []).append(h)
    docs = []
    for pi in range(N):
        pg = pi + 1
        if pg in starts_at_top:
            cur = starts_at_top[pg]
        if cur is None:
            kh = no = 0; h = "Preface"; t = f"Caitanya-maṅgala · Preface · p. {pg}"
        else:
            c = chap_lookup[(cur["kh"], cur["no"])]
            kname = next(n for k, n, _ in KHANDAS if k == cur["kh"])
            kh = [k for k, _, _ in KHANDAS].index(cur["kh"]) + 1; no = cur["no"]
            h = f"{kname} · Chapter {no}: {c['title']}" + (" [editorial title]" if c["editorial"] else "")
            t = f"Caitanya-maṅgala · {TITLE_SHORT[cur['kh']]} {no} · p. {pg}"
        doc = {"c": "cm", "r": f"CM p. {pg}", "t": t, "h": h, "b": texts[pi], "kh": kh, "ch": no, "pg": pg,
               "pdf": f"cm-{pi // 50}.pdf", "pdfp": pi % 50 + 1, "cr": CREDIT}
        gn = next((g for g in gap_notes if g["page"] == pg), None)
        if gn: doc["gap"] = gn["note"]
        docs.append(doc)
        # a chapter that begins lower on this page takes over for the NEXT page
        if pg in hp and pg not in starts_at_top:
            cur = hp[pg][-1]
    with open(os.path.join(OUT, "cm_docs.jsonl"), "w", encoding="utf-8") as f:
        for dd in docs: f.write(json.dumps(dd, ensure_ascii=False) + "\n")

    # ---- structure json
    khs = []
    for ki, (k, name, _) in enumerate(KHANDAS):
        chs = []
        for c in chapters:
            if c["kh"] != k: continue
            chs.append({"no": c["no"], "key": c["key"], "title": c["title"], "editorial": c["editorial"], "start": c["start"], "end": c["end"],
                        "pos": c["pos"], "gap": c["gap"] or None,
                        "subtopics": [{"no": s["no"], "title": s["title"], "start": s["start"], "end": s["end"], "pos": s["pos"], "conf": s["conf"], "how": s["how"],
                                       "guess": s["guess"]} for s in c["subtopics"]]})
        khs.append({"no": ki + 1, "key": k, "name": name, "chapters": chs})
    struct = {"book": "Śrī Caitanya-maṅgala", "pages_total": N,
              "note": "start/end are PDF page numbers of the 245-page PDF (the guide's 'source pages'); the PDF carries no printed page numbers. "
                      "pos = character offset in the page text (cm_docs b) where the subtopic/chapter begins; null = only the page is known. "
                      "conf: heading = anchored at a heading of the book, exact = matched by text (or page top), page = page only. "
                      "pages[p] = subtopics active on page p in reading order: from_pos is 0 when from_prev; to_next true when it continues onto the next page, "
                      "else to_pos is where it ends (null = at the end of the page text, or unknown). pos_known=false when a boundary on this page has no character position.",
              "khandas": khs, "gaps": gap_notes,
              "pages": {str(p): v for p, v in sorted(active.items())},
              "verification": verification}
    with open(os.path.join(OUT, "cm_structure.json"), "w", encoding="utf-8") as f:
        json.dump(struct, f, ensure_ascii=False, indent=1)

    # ---- pdf parts
    sys.path.insert(0, HERE)
    import cm_pdf_split
    parts, total = cm_pdf_split.split()

    # ---- report
    conf = Counter(s["conf"] for c in chapters for s in c["subtopics"])
    print(f"docs: {len(docs)} pages; pdf parts: {parts} ({total/1e6:.1f} MB)")
    print("subtopic positions:", dict(conf))
    print("OCR fixes applied:", dict(fixcount))
    print("\nchapter-start verification (guide start vs book 'Chapter N' heading):")
    bad = 0
    for r in verification:
        flag = "OK " if r["ok_start"] else "BAD"
        if not r["ok_start"]: bad += 1
        print(f"  {flag} {r['chapter']:<10} guide p.{r['guide_start']:<4} book p.{r['book_heading_page']}  title-overlap {r['title_overlap']}  | {r['guide_title'][:44]} | {(r['book_title'] or '')[:50]}")
    print("mismatching chapter starts:", bad)
    print("guide order anomalies:", anomalies or "none")
    print("\ngaps:", [(g["page"], g["marker"]) for g in gaps])
    multi = {}
    for pg, ch, no, cf, pos, why in method_log:
        multi.setdefault(pg, []).append((ch, no, cf, pos, why))
    sharedp = [p_ for p_ in byp if len(byp[p_]) >= 2]
    print(f"\npages with >=2 subtopic starts: {len(sharedp)}")
    for pg in sorted(sharedp):
        for ch, no, cf, pos, why in multi[pg]:
            print(f"  p.{pg:<4} {ch}#{no:<2} {cf:<8} pos={pos}  {why}")


if __name__ == "__main__":
    main()
