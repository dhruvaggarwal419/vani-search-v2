"""Śrī Kṛṣṇa Caitanya Carita Mahā-kāvya (Murāri Gupta): the user's PDF -> one document per verse.

  python build/ck_ingest.py [path-to-pdf]
  -> build/out/ck_docs.jsonl        one doc per verse (+ one 'Colophon' doc per sarga)
     build/out/ck_structure.json    prakramas -> sargas -> counts
  (page parts for 'Open the PDF at this page': build/ck_pdf_split.py -> site/pdf/ck-<k>.pdf)

PDF layout (checked on the real pages): every sarga opens with a block
    'Second Sarga' / sanskrit title / English title
then, repeated: the verse (Sanskrit lines, indented by 1 space; the verse number ends the last line; a line that is too long
continues on an indented line), the word-for-word paragraph (3 spaces, 'saḥ - He; jayati - ...'), the translation (2 spaces).
Any of the three can run over a page break (the text then continues WITHOUT indentation on the next page).
Page footers ('Book page N / Chapter index') are dropped.

The text layer of this PDF has lost some diacritics (ṛ, ṣ and a final ṃ are often missing: 'kṇa' for kṛṣṇa). A few patterns that can
only be one thing are put back in the Sanskrit lines and word-for-word text (REPAIRS); the English translation is untouched."""
import json
import os
import re
import sys

import fitz

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "build", "out")
PDF = os.path.expanduser("~/Downloads/Sri_Krsna_Caitanya_Carita_Maha_Kavya_Indexed.pdf")
PART = 50
EXPECTED_TOTAL = 1927          # the book's own closing verse: 'nineteen hundred and twenty-seven ślokas'

ORD = {w: i + 1 for i, w in enumerate("First Second Third Fourth Fifth Sixth Seventh Eighth Ninth Tenth Eleventh Twelfth Thirteenth Fourteenth "
                                      "Fifteenth Sixteenth Seventeenth Eighteenth Nineteenth Twentieth".split())}
for i, w in enumerate("first second third fourth fifth sixth seventh eighth ninth".split()):
    ORD[f"Twenty-{w}"] = 21 + i
SARGA = re.compile(r"^(%s)(?: and last)? Sarga$" % "|".join(sorted(ORD, key=len, reverse=True)))
PRAK = re.compile(r"^(FIRST|SECOND|THIRD|FOURTH) PRAKRAMA$")
PRAK_NO = {"FIRST": 1, "SECOND": 2, "THIRD": 3, "FOURTH": 4}
FOOTER = re.compile(r"^Book page \d+\s*\nChapter index$")
NUM_END = re.compile(r"(?<=\S)\s+(\d{1,3})\s*$")
SEP = re.compile(r"^\*(\s+\*)+$")

# letters the PDF's text layer drops where only one reading is possible (clusters that cannot occur in Sanskrit as printed)
REPAIRS = [(r"\bkṇ", "kṛṣṇ"), (r"\bKṇ", "Kṛṣṇ"), (r"(?<=[aāeo])kṇ", "kṛṣṇ"), (r"vaiṇav", "vaiṣṇav"), (r"Vaiṇav", "Vaiṣṇav"),
           (r"\bdtv", "dṛṣṭv"), (r"\bpthiv", "pṛthiv"), (r"\bghe\b", "gṛhe"), (r"\bkta-", "kṛta-"), (r"\bkrta-", "kṛta-")]


def repair(s):
    for a, b in REPAIRS:
        s = re.sub(a, b, s)
    return s


def join(prev, nxt):
    """Re-join a hard-wrapped paragraph: a line that ends with a hyphen continues the same word/compound."""
    prev = prev.rstrip()
    nxt = nxt.strip()
    if not prev:
        return nxt
    return prev + nxt if prev.endswith("-") else prev + " " + nxt


def read_lines(pdf):
    """[(pdf page, indent, text, block id)] in reading order, footers removed."""
    out = []
    blk = 0
    for pn in range(5, pdf.page_count + 1):
        for b in pdf[pn - 1].get_text("blocks"):
            if b[6] != 0:
                continue
            t = b[4].rstrip("\n")
            if FOOTER.match(t.strip()):
                continue
            blk += 1
            for ln in t.split("\n"):
                ln = ln.rstrip()
                if not ln.strip() or ln.strip() == "Folio Archives":
                    continue
                out.append((pn, len(ln) - len(ln.lstrip(" ")), ln.strip(), blk))
    return out


EN = set("the of and to in was his he is with that who a by for on as it are were has had be this at from they their them she her we you".split())


def words(t):
    return [w.strip("\"'“”‘’.,;:!?()") for w in t.lower().split()]


def english_like(t):
    """a line of the English translation (never a Sanskrit verse line or a word-for-word line)"""
    if " / " in t or " - " in t or NUM_END.search(t):
        return False
    return sum(1 for w in words(t) if w in EN) >= 2


DIA = re.compile(r"[āīūṛṝḷṅñṭḍśṣṇḥṃṁ]")


def verse_like(t):
    """Sanskrit verse text that lost its indentation at a page top: diacritics, no English words, no 'word - meaning' pairs"""
    return len(t) > 20 and " - " not in t and bool(DIA.search(t)) and not any(w in EN for w in words(t))


def starts_syn(t, ind):
    return " - " in t or (ind == 3 and ";" in t and not english_like(t))


def norm_t(x):
    return re.sub(r"[\s\"'“”‘’,.]+", "", x).lower()


def main(path=PDF):
    pdf = fitz.open(path)
    labels = {pn: pdf[pn - 1].get_label() or str(pn) for pn in range(1, pdf.page_count + 1)}
    # sarga titles (exact spelling) from the bookmarks '1.1 A Summary of …'
    bm = {}
    for lvl, title, pg in pdf.get_toc():
        m = re.match(r"^(\d+)\.(\d+)\s+(.*)$", title)
        if lvl == 2 and m:
            bm[(int(m.group(1)), int(m.group(2)))] = (m.group(3).strip(), pg)
    lines = read_lines(pdf)
    docs, anomalies, sargas = [], [], []
    prak, sarga, state = 0, None, None
    cur = None                      # the verse being read: {"lines": [...], "page": n, "num": int|None}
    group = []                      # verses read since the last word-for-word / translation paragraphs (they share them)
    syn, tl, colo, colo_page, sec = "", [], [], 5, ""

    def title_of(s):
        return bm.get((s["kh"], s["ch"]), (s["title"], 0))[0]

    def emit_group():
        nonlocal group, syn, tl
        if not group:
            return
        s = sarga
        nums = [g["num"] for g in group]
        grp = ("-".join(str(n) for n in (nums[0], nums[-1])) if nums[-1] > nums[0] else ",".join(str(n) for n in nums)) if len(nums) > 1 else ""
        for g in group:
            n = g["num"]
            part, pp = (g["page"] - 1) // PART, (g["page"] - 1) % PART + 1
            d = {"c": "ck", "t": f"CK {s['kh']}.{s['ch']}.{n}", "r": f"CK {s['kh']}.{s['ch']}.{n}",
                 "h": f"Prakrama {s['kh']} · Sarga {s['ch']}: {title_of(s)}", "tr": repair("\n".join(g["lines"])), "sy": repair(syn.strip()),
                 "tl": "\n".join(tl).strip(), "kh": s["kh"], "ch": s["ch"], "v": n, "pdf": f"ck-{part}.pdf", "pdfp": pp,
                 "pg": labels[g["page"]]}
            if grp:
                d["grp"] = grp                       # the word-for-word and the translation belong to verses nums[0]..nums[-1] together
            if g.get("sec"):
                d["sec"] = g["sec"]
            docs.append(d)
        group, syn, tl = [], "", []

    def close_cur():
        """the verse being read is complete (or the text ends): add it to the group"""
        nonlocal cur
        if cur is None:
            return
        s = sarga
        n = cur["num"]
        if n is None:
            n = s["last"] + 1
            anomalies.append(f"CK {s['kh']}.{s['ch']}: verse without a printed number after {s['last']} (page {cur['page']}); numbered {n}")
        if n != s["last"] + 1:
            anomalies.append(f"CK {s['kh']}.{s['ch']}: numbering goes {s['last']} -> {n} (page {cur['page']})")
        s["last"] = n
        s["nums"].append(n)
        cur["num"] = n
        group.append(cur)
        cur = None

    def finish_colophon():
        nonlocal colo
        if colo and sarga:
            s = sarga
            docs.append({"c": "ck", "t": f"CK {s['kh']}.{s['ch']} · Colophon", "r": f"CK {s['kh']}.{s['ch']} · Colophon",
                         "h": f"Prakrama {s['kh']} · Sarga {s['ch']}: {title_of(s)}", "tl": " ".join(colo), "kh": s["kh"], "ch": s["ch"], "v": 0,
                         "pdf": f"ck-{(colo_page - 1) // PART}.pdf", "pdfp": (colo_page - 1) % PART + 1, "pg": labels[colo_page]})
        colo = []

    def end_all():
        close_cur()
        emit_group()
        finish_colophon()

    i = 0
    while i < len(lines):
        pn, ind, s, blk = lines[i]
        i += 1
        m = SARGA.match(s) if ind == 0 else None
        if m:
            end_all()
            n = ORD[m.group(1)]
            if n == 1:
                prak += 1
            # the header is one block: ordinal / Sanskrit title / English title (the English title can wrap into the next lines)
            tit = []
            while i < len(lines) and lines[i][3] == blk:
                tit.append(lines[i][2])
                i += 1
            while (i < len(lines) and len(tit) < 4 and lines[i][1] != 1 and not NUM_END.search(lines[i][2]) and " - " not in lines[i][2]
                   and not SARGA.match(lines[i][2]) and not PRAK.match(lines[i][2]) and not SEP.match(lines[i][2])
                   and not lines[i][2].startswith("Thus ends") and lines[i][1] in (0, 2, 3)):
                tit.append(lines[i][2])
                i += 1
            title_sa = tit[0] if tit else ""
            sarga = {"kh": prak, "ch": n, "title_sa": title_sa, "title": " ".join(tit[1:]), "first_pdf_page": pn, "last": 0, "nums": []}
            sargas.append(sarga)
            state = None
            continue
        m = PRAK.match(s)
        if m:
            end_all()
            prak = PRAK_NO[m.group(1)] - 1      # the following 'First Sarga' adds one back
            continue
        if sarga is None:
            continue                            # title page
        if SEP.match(s):
            end_all()
            state = None
            continue
        if s.startswith("Thus ends the") and (state != "V" or not NUM_END.search(s)):
            end_all()
            colo, colo_page, state = [s], pn, "C"
            continue
        if state == "C":
            colo.append(s)
            continue
        if ind == 0 and state in ("S", "T") and verse_like(s) and (" / " in s or state == "T"):
            ind = 1                                          # a verse that starts without its indent (new page)
        if ind == 1 and state in ("A", "S", "T") and (starts_syn(s, 3) and state == "A" and " / " not in s and not NUM_END.search(s)
                                                       or english_like(s) and state in ("S", "T")):
            # a paragraph that is indented like a verse line (the layout varies): word-for-word after a verse, translation after that
            if state == "A":
                state, syn = "S", s
            elif state == "S":
                state, tl = "T", [s]
            else:
                tl.append(s)
            continue
        if ind == 1:                                        # a verse line
            if state == "V":
                cur["lines"].append(s)
            else:
                if state in ("S", "T"):                     # the previous group is complete
                    emit_group()
                close_cur()
                cur, state = {"lines": [s], "page": pn, "num": None}, "V"
            mm = NUM_END.search(cur["lines"][-1])
            if mm:
                cur["num"] = int(mm.group(1))
                cur["lines"][-1] = cur["lines"][-1][:mm.start()].rstrip()
                close_cur()
                state = "A"
            continue
        if state == "V":                                    # continuation of the last verse line (indent 0 or >= 4)
            cur["lines"][-1] = join(cur["lines"][-1], s)
            mm = NUM_END.search(cur["lines"][-1])
            if mm:
                cur["num"] = int(mm.group(1))
                cur["lines"][-1] = cur["lines"][-1][:mm.start()].rstrip()
                close_cur()
                state = "A"
            continue
        if ind >= 2 and state in ("A", "S", "T"):
            if state == "A":
                if starts_syn(s, ind):
                    state, syn = "S", s
                else:
                    state, tl = "T", [s]
            elif state == "S":
                state, tl = "T", [s]
            else:
                tl.append(s)                                # a second paragraph of the translation
            continue
        if ind >= 2:
            anomalies.append(f"CK {sarga['kh']}.{sarga['ch']}: paragraph outside a verse on page {pn}: {s[:60]}")
            continue
        # no indent: continues the paragraph we are in
        if state == "S":
            syn = join(syn, s)
        elif state == "T":
            tl[-1] = join(tl[-1], s)
        elif state == "A":                                    # a paragraph that starts at the top of a page; be tolerant
            if " - " in s:
                state, syn = "S", s
            else:
                state, tl = "T", [s]
        else:
            anomalies.append(f"CK {sarga['kh']}.{sarga['ch']}: loose text on page {pn}: {s[:60]}")
    end_all()

    # ---- checks and output
    os.makedirs(OUT, exist_ok=True)
    with open(f"{OUT}/ck_docs.jsonl", "w", encoding="utf-8") as f:
        for d in docs:
            f.write(json.dumps(d, ensure_ascii=False) + "\n")
    by = {}
    for s in sargas:
        by.setdefault(s["kh"], []).append({"sarga": s["ch"], "title_sa": s["title_sa"], "title": title_of(s),
                                           "first_pdf_page": s["first_pdf_page"], "first_book_page": labels[s["first_pdf_page"]], "verses": len(s["nums"])})
    struct = {"prakramas": [{"no": k, "sargas": by[k]} for k in sorted(by)]}
    json.dump(struct, open(f"{OUT}/ck_structure.json", "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    verses = [d for d in docs if d["v"] > 0]
    print(f"{len(sargas)} sargas, {len(verses)} verses (the book says {EXPECTED_TOTAL}), {len(docs) - len(verses)} colophon docs")
    for k in sorted(by):
        print(f"  prakrama {k}: {len(by[k])} sargas, {sum(x['verses'] for x in by[k])} verses")
    bad_title = [(s["kh"], s["ch"]) for s in sargas if (s["kh"], s["ch"]) not in bm]
    if bad_title:
        print("sargas without a bookmark:", bad_title)
    print("verses with empty tr / sy / tl:", {f: sum(1 for d in verses if not d.get(f)) for f in ("tr", "sy", "tl")},
          "| verses sharing a group translation:", sum(1 for d in verses if d.get("grp")))
    print(f"{len(anomalies)} numbering / layout anomalies")
    for a in anomalies[:80]:
        print("  ", a)
    return docs, anomalies


if __name__ == "__main__":
    main(*(sys.argv[1:2] or [PDF]))
