"""Śrī Caitanya-bhāgavata (PDF) -> one document per verse: build/out/cb_docs.jsonl + build/out/cb_structure.json

Source: the user's 'Chaitanya Bhagvat.pdf' (4,740 pages, text layer + bookmarks), set in ~/Downloads (or pass the path as argv[1]).
Layout facts the parser relies on (checked on the real pages):
  * every verse starts with a centred bold line 'TEXT n' / 'TEXTS n-m' (a right-aligned 'CB Ādi-khaṇḍa 2.3' header usually precedes it,
    but ~770 verses have none, so the TEXT line is the delimiter and the header is only a cross-check);
  * the verse itself is a run of italic lines; Ādi-khaṇḍa then has 'TRANSLATION' and 'COMMENTARY' labels, Madhya / Antya have none
    (bold lines = translation, regular lines = Gauḍīya-bhāṣya commentary);
  * footnotes are set small (15 pt vs 20 pt) at page bottoms, a few in an old font encoding (ä å ç … = ā ṛ ś …), which is repaired.
Re-runnable (< 2 min).  Usage: python3 build/cb_ingest.py [path/to/Chaitanya\\ Bhagvat.pdf]"""
import collections
import json
import os
import re
import sys

import fitz

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "build", "out")
SRC = sys.argv[1] if len(sys.argv) > 1 else os.path.expanduser("~/Downloads/Chaitanya Bhagvat.pdf")
PART = 50
# no credit line is stored for this book
KH = {"adi": ("Ādi", "Ādi-khaṇḍa", 1), "madhya": ("Madhya", "Madhya-khaṇḍa", 2), "antya": ("Antya", "Antya-khaṇḍa", 3)}
NUM = {w: i for i, w in enumerate("zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split())}
NUM.update({"twenty": 20, "thirty": 30})

# old Balaram-font characters that survive in a few footnote pages
BAL = {"ä": "ā", "Ä": "Ā", "é": "ī", "É": "Ī", "ü": "ū", "Ü": "Ū", "å": "ṛ", "Å": "Ṛ", "è": "ṝ", "ì": "ṅ", "Ì": "Ṅ", "ï": "ñ", "Ï": "Ñ",
       "ö": "ṭ", "Ö": "Ṭ", "ò": "ḍ", "Ò": "Ḍ", "ë": "ṇ", "Ë": "Ṇ", "ç": "ś", "Ç": "Ś", "ñ": "ṣ", "Ñ": "Ṣ", "à": "ṁ", "À": "Ṁ", "ù": "ḥ", "Ù": "Ḥ", "ÿ": "ḷ"}
GARBLED = re.compile(r"[äÄéÉüÜåÅèìÌïÏöÖòÒëËçÇÑàÀùÙÿ]")
STRONG_GARBLED = re.compile(r"[äÄéÉüÜåÅèìÌïÏöÖòÒëËçÇàÀùÙÿ]")      # (ñ/Ñ alone is a real letter)


def debal(t):
    return "".join(BAL.get(c, c) for c in t)


def fix_title(s):
    # the bookmarks carry 'Ḋ'/'ḋ' (d with a dot above) for 'ḍ', and capitals inside words ('PuṇḊarīka', 'Ādi-khaṇḊa')
    s = s.replace("ḋ", "ḍ")
    s = re.sub(r"(?<=[a-zāīūṛṝḷṅñṭḍṇśṣṁḥ])([ḊṬṆḌ])", lambda m: {"Ḋ": "ḍ", "Ḍ": "ḍ", "Ṭ": "ṭ", "Ṇ": "ṇ"}[m.group(1)], s)
    s = s.replace("Ḋ", "Ḍ")
    s = s.replace("Placesto", "Places to").replace("  ", " ")
    return s.strip().rstrip(":").strip()


def chapter_no(title):
    m = re.match(r"Chapter\s+([A-Za-z\-]+)", title)
    if not m:
        return None
    n = 0
    for w in m.group(1).lower().split("-"):
        n += NUM.get(w, 0)
    return n or None


# ---------------------------------------------------------------- reading the PDF
def read_lines(doc):
    """pages -> list of line dicts (text, size, italic, bold, x0, x1, pg) in reading order"""
    pages = []
    for pn in range(doc.page_count):
        out = []
        for b in doc[pn].get_text("dict")["blocks"]:
            for l in b.get("lines", []):
                sp = [s for s in l["spans"] if s["text"].strip() or s["text"]]
                if not sp:
                    continue
                text = "".join(s["text"] for s in sp).replace(" ", " ")
                if not text.strip():
                    continue
                if STRONG_GARBLED.search(text):         # a line in the old Balaram encoding (Çréla, Kåñëa): repair it whole
                    text = debal(text)
                w = collections.Counter()
                for s in sp:
                    w[round(s["size"])] += len(s["text"])
                it = sum(len(s["text"]) for s in sp if "Italic" in s["font"]) >= 0.6 * max(1, len(text))
                bd = sum(len(s["text"]) for s in sp if "Bold" in s["font"]) >= 0.6 * max(1, len(text))
                out.append({"t": re.sub(r"\s+", " ", text).strip(), "size": w.most_common(1)[0][0], "it": it, "bd": bd,
                            "x0": l["bbox"][0], "x1": l["bbox"][2], "pg": pn + 1})
        pages.append(out)
    return pages


def paras(lines, join_verse=False):
    """hard-wrapped lines -> paragraphs separated by a blank line.  A line ends a paragraph when it is short (does not reach the
    right margin) and ends like a sentence.  A line ending in '-' is joined without space (IAST compounds)."""
    out, cur = [], ""
    for i, l in enumerate(lines):
        t = l["t"]
        if cur:
            cur = cur + t if cur.endswith(("-", "—", "–")) else cur + " " + t
        else:
            cur = t
        end = re.search(r"[.?!:;।॥”’)\]]$", t) is not None
        if end and l["x1"] < 540 and i < len(lines) - 1:
            out.append(cur)
            cur = ""
    if cur:
        out.append(cur)
    return "\n\n".join(x.strip() for x in out if x.strip())


# ---------------------------------------------------------------- structure from the bookmarks
def structure(doc):
    toc = doc.get_toc()
    khanda, items = None, []
    for lvl, title, pg in toc:
        t = fix_title(title)
        low = t.lower()
        if low.startswith("ādi-kha") or low.startswith("adi-kha"):
            khanda = "adi"
        elif low.startswith("madhya-kha"):
            khanda = "madhya"
        elif low.startswith("antya kha") or low.startswith("antya-kha"):
            khanda = "antya"
        items.append({"title": t, "page": pg, "khanda": khanda, "chapter": chapter_no(t), "kind": "chapter" if chapter_no(t) else ("meta" if low in ("table of contents", "title page") or "-kha" in low or "kha" in low.split()[-1:] else "front")})
    return items


def main():
    doc = fitz.open(SRC)
    P = read_lines(doc)
    items = structure(doc)
    N = doc.page_count
    docs, struct, issues = [], {"khandas": []}, []
    stats = collections.Counter()
    kh_entry = {}
    for k, v in KH.items():
        kh_entry[k] = {"key": k, "name": v[1], "chapters": []}
        struct["khandas"].append(kh_entry[k])

    # a verse starts at its 'CB Ādi-khaṇḍa 2.3' header (right-aligned) and/or at its 'TEXT 3' line.  In the PDF the two are sometimes fused
    # ('TCB Madhya-khaṇḍa 5.126' + 'EXT 126'), a few verses have only the header, ~770 only the TEXT line.
    TEXT = re.compile(r"^(?:TEXTS?|EXTS?|XTS?)\s+(\d+)(?:\s*-\s*(\d+))?$")
    HDR = re.compile(r"^(?:T|TE|TEX)?CB\s+\S+\s+(\d+)\.(\d+)(?:\s*-\s*(\d+))?$")
    n_items = len(items)
    consumed = set()
    for idx, it in enumerate(items):
        if it["kind"] == "meta":
            continue
        if idx in consumed:
            continue
        j = idx + 1
        inner = []
        while j < n_items and it["kind"] == "chapter" and items[j]["kind"] == "front":
            inner.append(items[j]); consumed.add(j); j += 1
        end_page = (items[j]["page"] - 1) if j < n_items else N
        if end_page < it["page"]:
            end_page = it["page"]
        kh = it["khanda"]
        if kh is None:
            continue
        kname, kfull, kno = KH[kh]
        if it["kind"] == "front":
            # Dedication / Gauḍīya-bhāṣya / Opening Words: one document each
            lines = [l for pg in range(it["page"], end_page + 1) for l in P[pg - 1]]
            lines = [l for l in lines if l["t"] != it["title"]]
            body = paras([l for l in lines if l["size"] >= 17])
            if body.strip():
                docs.append({"c": "cb", "t": f"CB {kname} · {it['title']}", "r": f"CB {kname} · {it['title']}", "h": f"{kfull} · {it['title']}",
                             "b": body, "kh": kno, "ch": 0, "v": 0, "pg": it["page"]})
            continue
        # a chapter: bookmark page .. page before the next bookmark
        ch = it["chapter"]
        ctitle = re.sub(r"^Chapter\s+[A-Za-z\-]+\s*:?\s*", "", it["title"]).strip().rstrip(":").strip()
        h = f"{kfull} · Chapter {ch}: {ctitle}"
        lines = [l for pg in range(it["page"], end_page + 1) for l in P[pg - 1]]
        # chapter heading lines at the very top are not text
        words = set(re.findall(r"\w+", it["title"].lower()))
        while lines and set(re.findall(r"\w+", lines[0]["t"].lower())) <= words and len(lines[0]["t"]) < 120:
            lines.pop(0)
        cur = None                       # the verse being read
        intro, notes_intro = [], []
        verses = []
        mode = "intro"
        implicit = False
        # the front matter of Ādi 1 (Gauḍīya-bhāṣya / Opening Words) are separate bookmarks; their pages are inside this span only when they
        # have no bookmark of their own, so split here on their title lines
        for l in lines:
            t = l["t"]
            hm = HDR.match(t) if l["x0"] > 300 else None
            if hm:
                if int(hm.group(1)) != ch:
                    issues.append(f"header chapter mismatch: {kname} ch{ch} page {l['pg']}: '{t}'")
                v1, v2 = int(hm.group(2)), int(hm.group(3)) if hm.group(3) else None
                if v2 is not None and (v2 <= v1 or v2 - v1 > 20):      # typos in the PDF headers ('7.100-1101', '17.083-187'): the TEXT line gives the range
                    issues.append(f"header range ignored: '{t}' (page {l['pg']})")
                    v2 = None
                if cur is not None and not (cur["tr"] or cur["tl"] or cur["cm"] or cur["fn"]) and cur["v"] == v1 and not cur["hdr"]:
                    cur["hdr"] = True                      # on some pages the TEXT line comes before its header: same verse
                    if v2 and not cur["vend"]:
                        cur["vend"] = v2
                    continue
                cur = {"v": v1, "vend": v2, "pg": l["pg"], "tr": [], "tl": [], "cm": [], "fn": [], "hdr": True, "mode": "verse"}
                verses.append(cur)
                continue
            m = TEXT.match(t) if (l["bd"] or l["x0"] > 200) else None
            if m:
                v1, v2 = int(m.group(1)), int(m.group(2)) if m.group(2) else None
                if cur is not None and cur["hdr"] and not cur["tr"] and not cur["cm"] and not cur["tl"] and not cur.get("texted"):
                    cur["texted"] = True                  # the TEXT line that goes with the header just read
                    if cur["v"] != v1:                    # the header has a typo ('1.905' for 95): the TEXT line wins
                        issues.append(f"header/TEXT mismatch fixed: {kname} {ch}: header {cur['v']} vs TEXT {v1} (page {l['pg']})")
                        cur["v"] = v1
                    if v2:
                        cur["vend"] = v2
                    continue
                cur = {"v": v1, "vend": v2, "pg": l["pg"], "tr": [], "tl": [], "cm": [], "fn": [], "hdr": False, "mode": "verse", "texted": True}
                verses.append(cur)
                continue
            if l["size"] < 17:                       # footnote
                (cur["fn"] if cur else notes_intro).append(l)
                continue
            if cur is None:
                intro.append(l)
                continue
            if t == "TRANSLATION" and l["x0"] > 150:
                cur["mode"] = "tl"
                cur["labels"] = True
                continue
            if t == "COMMENTARY" and l["x0"] > 150:
                cur["mode"] = "cm"
                continue
            if cur["mode"] == "verse":
                if (l["it"] or l["x0"] > 40) and not cur.get("labels"):          # verse lines are italic and/or centred
                    cur["tr"].append(l)
                    continue
                cur["mode"] = "tl"                       # no label: first non-italic line starts the translation
                cur["implicit"] = True
            if cur["mode"] == "tl":
                if cur.get("implicit") and not l["bd"]:
                    cur["mode"] = "cm"
                    cur["cm"].append(l)
                else:
                    cur["tl"].append(l)
                continue
            cur["cm"].append(l)
        # ---- documents of this chapter
        first_idx = len(docs)
        # chapter introduction (summary), with the notes that belong to it
        titles = [x["title"] for x in inner]
        sections, name, buf = [], "Summary", []
        for l in intro:
            if l["t"] in titles and l["t"] not in [n for n, _ in sections] and l["t"] != name:
                sections.append((name, buf)); name, buf = l["t"], []
            elif l["t"] in titles:
                continue                                    # a heading repeated at a page break
            else:
                buf.append(l)
        sections.append((name, buf))
        for sname, sbuf in sections:
            txt = paras(sbuf)
            if sname == "Summary" and notes_intro:
                txt += "\n\nNotes:\n" + debal(paras(notes_intro))
            if txt.strip():
                label = "Summary" if sname == "Summary" else sname
                docs.append({"c": "cb", "t": f"CB {kname} {ch} · {label}", "r": f"CB {kname} {ch} · {label}", "h": h, "b": txt, "kh": kno, "ch": ch, "v": 0,
                             "pg": (sbuf[0]["pg"] if sbuf else it["page"])})
        prev = 0
        nv = 0
        live = [v for v in verses if (v["tr"] or v["tl"] or v["cm"] or v["fn"])]
        seen_nums = set()
        for k, v in enumerate(live):
            if v["v"] <= prev and not v["vend"]:
                nxt = live[k + 1]["v"] if k + 1 < len(live) else None
                if nxt is not None and nxt - prev == 2:
                    issues.append(f"{kname} {ch}: '{v['v']}' printed again after {prev} (page {v['pg']}), next is {nxt}: numbered {prev + 1} (the PDF has a typo)")
                    v["v"] = prev + 1
                elif v["v"] in seen_nums:
                    v["suffix"] = "b"
                    issues.append(f"{kname} {ch}: verse {v['v']} appears twice in the PDF (page {v['pg']}): the second is cited as {v['v']}b")
            seen_nums.add(v["v"])
            if not v.get("suffix"):
                prev = max(prev, v["vend"] or v["v"])
        prev = 0
        for v in verses:
            if not (v["tr"] or v["tl"] or v["cm"] or v["fn"]):
                issues.append(f"empty verse shell dropped: {kname} {ch}.{v['v']} (page {v['pg']})")
                continue
            rng = (f"{v['v']}-{v['vend']}" if v["vend"] else f"{v['v']}") + v.get("suffix", "")
            r = f"CB {kname} {ch}.{rng}"
            last = v["vend"] or v["v"]
            if v["v"] != prev + 1:
                issues.append(f"{kname} {ch}: verse numbering {prev} -> {v['v']} (page {v['pg']})" + (" [duplicate/out of order]" if v["v"] <= prev else " [gap]"))
            prev = max(prev, last)
            nv += (v["vend"] - v["v"] + 1) if v["vend"] else 1
            if not v["tr"]:                                    # the 'verse' is a quotation set later in the entry (introduction, quoted verse, TRANSLATION)
                quote = [l for l in v["cm"] if l["it"] and l["x0"] > 40]
                if quote:
                    v["tr"] = quote
                    v["cm"] = [l for l in v["cm"] if l not in quote]
            if not v["tl"] and v["cm"] and not v.get("labels"):    # translation set in the commentary's own type: the first paragraph
                cut = len(v["cm"])
                for i, l in enumerate(v["cm"]):
                    if re.search(r"[.?!”’)\]]$", l["t"]) and l["x1"] < 540:
                        cut = i + 1
                        break
                v["tl"], v["cm"] = v["cm"][:cut], v["cm"][cut:]
            body = paras(v["cm"])
            if v["fn"]:
                fn = paras(v["fn"])
                if GARBLED.search(fn):
                    fn = debal(fn)
                body = (body + "\n\n" if body else "") + "Notes:\n" + fn
            d = {"c": "cb", "t": r, "r": r, "h": h, "tr": "\n".join(l["t"] for l in v["tr"]), "tl": paras(v["tl"]), "b": body,
                 "kh": kno, "ch": ch, "v": v["v"], "pg": v["pg"]}
            if v["vend"]:
                d["vend"] = v["vend"]
            if not d["tr"]:
                stats["empty_tr"] += 1
            if not d["tl"]:
                stats["empty_tl"] += 1
            docs.append(d)
        kh_entry[kh]["chapters"].append({"ch": ch, "title": ctitle, "first_pdf_page": it["page"], "verses": nv, "last_verse": prev, "doc_first": first_idx})
        stats["chapters"] += 1
    # ---- pdf part + page of every document
    for d in docs:
        k = (d["pg"] - 1) // PART
        d["pdf"], d["pdfp"] = f"cb-{k}.pdf", (d["pg"] - 1) % PART + 1
    # ---- mojibake / leftovers
    bad = [d["r"] for d in docs if GARBLED.search(d.get("tl", "") + d.get("tr", "") + d.get("b", "")) and not d["r"].endswith("Notes")]
    os.makedirs(OUT, exist_ok=True)
    with open(f"{OUT}/cb_docs.jsonl", "w", encoding="utf-8") as f:
        for d in docs:
            f.write(json.dumps(d, ensure_ascii=False) + "\n")
    json.dump(struct, open(f"{OUT}/cb_structure.json", "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    verse_docs = [d for d in docs if d["v"]]
    print(f"{len(docs)} documents ({len(verse_docs)} verse documents, {sum((d.get('vend') or d['v']) - d['v'] + 1 for d in verse_docs)} verse numbers), "
          f"{stats['chapters']} chapters; empty translation: {stats['empty_tl']}, empty verse text: {stats['empty_tr']}")
    for k, e in kh_entry.items():
        print(f"  {e['name']}: {len(e['chapters'])} chapters, verses per chapter: " + ", ".join(str(c["verses"]) for c in e["chapters"]))
    print(f"numbering issues: {len(issues)}")
    for s in issues[:60]:
        print("  ", s)
    if len(issues) > 60:
        print("   ...", len(issues) - 60, "more")
    if bad:
        print("documents still containing old-encoding characters:", bad[:20])


if __name__ == "__main__":
    main()
