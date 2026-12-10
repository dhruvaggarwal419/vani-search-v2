"""Pastime comparison table (Four Chaitanya Biographies) -> build/out/pastimes.json + build/out/pastimes_check.csv

Source PDF: Four_Chaitanya_Biographies_Pastime_Comparison.pdf (46 pages: cover, contents, 43 table pages, sources page).
Columns: CC (Chaitanya-caritamrita), CB (Chaitanya Bhagavata), CM (Chaitanya Mangala), CK (Caitanya Carita Maha-kavya).
Parsing uses span coordinates (PyMuPDF): row starts at the 3-digit id (size 8, first column); title = size-10 spans; note = size ~8.3
grey spans in the title column; cell text is assigned to a column by x position; inside a cell a new reference starts at a line that begins
with a book-specific key (lila / khanda name, or  d.d  for the Maha-kavya), other lines continue the previous reference.
Re-runnable:  python3 build/pastimes_extract.py [path-to-pdf]
"""
import csv, json, os, re, sys
import fitz

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "out")
PDF = sys.argv[1] if len(sys.argv) > 1 else os.path.expanduser("~/Downloads/Four_Chaitanya_Biographies_Pastime_Comparison.pdf")
BOOKS = ["cc", "cb", "cm", "ck"]
COLX = [(255, 395, "cc"), (395, 535, "cb"), (535, 675, "cm"), (675, 9999, "ck")]   # verified against every table page header below
KINDS = ("Related", "Summary", "Mention")
KIND_RE = re.compile(r"^(Related|Summary|Mention):\s*")
LILA = {"adi": "Adi", "madhya": "Madhya", "antya": "Antya"}
CMK = {"sutra": "Sutra", "adi": "Adi", "madhya": "Madhya", "sesa": "Sesa", "sesha": "Sesa", "shesha": "Sesa"}


def ranges_of(txt):
    """'14-29, 50-83' -> [[14,29],[50,83]]; '15' -> [[15,15]]; returns (ranges, leftover)"""
    out, left = [], []
    for part in re.split(r"\s*[,;]\s*", txt.strip()):
        if not part:
            continue
        m = re.fullmatch(r"(\d+)\s*[-–—]\s*(\d+)", part)
        if m:
            out.append([int(m[1]), int(m[2])])
        elif re.fullmatch(r"\d+", part):
            out.append([int(part), int(part)])
        else:
            left.append(part)
    return out, left


def parse_vref(text, names, key):
    """CC / CB:  'Adi 3.14-29, 50-83' | 'Madhya 3' | 'Adi 2' -> dict, or None"""
    mc = re.fullmatch(r"([A-Za-z]+)\s+(\d+)\s*[-–—]\s*(\d+)", text.strip())       # several whole chapters: 'Madhya 21-23'
    if mc and mc[1].lower() in names:
        return {"text": text, key: names[mc[1].lower()], "ch": int(mc[2]), "ch_end": int(mc[3]), "ranges": [], "level": "chapter"}
    m = re.fullmatch(r"([A-Za-z]+)\s+(\d+)(?:\.(.*))?", text.strip())
    if not m or m[1].lower() not in names:
        return None
    d = {"text": text, key: names[m[1].lower()], "ch": int(m[2])}
    if m[3] is None or not m[3].strip():
        d["ranges"], d["level"] = [], "chapter"
        return d
    rg, left = ranges_of(m[3])
    if left or not rg:
        return None
    d["ranges"], d["level"] = rg, "verse"
    return d


def parse_cm(text):
    """'Sutra 2 source pp. 17-20, 37-41, 47-48' | 'Adi 1 source p. 47' | 'Madhya 3' """
    m = re.fullmatch(r"([A-Za-z]+)\s+(\d+)(?:\s+source\s+pp?\.\s*(.*))?", text.strip(), re.I)
    if not m or m[1].lower() not in CMK:
        return None
    d = {"text": text, "khanda": CMK[m[1].lower()], "ch": int(m[2]), "pages": [], "level": "chapter"}
    if m[3]:
        rg, left = ranges_of(m[3])
        if left or not rg:
            return None
        d["pages"], d["level"] = rg, "page"
    return d


def parse_ck(text):
    """'1.2.11-14' | '1.5.16-22, 28-29' | '2.8' (whole sarga)"""
    m = re.fullmatch(r"(\d+)\.(\d+)(?:\.(.*))?", text.strip())
    if not m:
        return None
    d = {"text": text, "prakrama": int(m[1]), "sarga": int(m[2])}
    if m[3] is None or not m[3].strip():
        d["ranges"], d["level"] = [], "chapter"
        return d
    rg, left = ranges_of(m[3])
    if left or not rg:
        return None
    d["ranges"], d["level"] = rg, "verse"
    return d


def starts_new(book, line):
    if book in ("cc", "cb"):
        return bool(re.match(r"(Adi|Madhya|Antya)\b", line, re.I))
    if book == "cm":
        return bool(re.match(r"(Sutra|Adi|Madhya|Sesa|Sesha)\b", line, re.I))
    return bool(re.match(r"\d+\.\d+", line))


def cell_refs(book, lines, unparsed, rid):
    """lines: list of text lines of one cell (top to bottom) -> list of reference dicts"""
    items = []                                   # [kind, text]
    for ln in lines:
        ln = ln.strip()
        if not ln:
            continue
        kind = ""
        m = KIND_RE.match(ln)
        if m:
            kind, ln = m[1], ln[m.end():].strip()
            if not ln:                           # label alone on its line: applies to the next line
                items.append([kind, ""])
                continue
        if items and items[-1][1] == "" and items[-1][0]:
            items[-1][1] = ln
            continue
        if kind or not items or starts_new(book, ln):
            items.append([kind, ln])
        else:
            items[-1][1] += " " + ln
    refs = []
    for kind, text in items:
        text = re.sub(r"\s+", " ", text).strip()
        text = re.sub(r"\s+([,;])", r"\1", text)
        if book == "ck":                         # several sargas in one line: '1.2.11-14, 1.3.4'
            parts = re.split(r",\s*(?=\d+\.\d+)", text)
        else:
            parts = [text]
        for p in parts:
            core, label, flag = p, "", ""
            m = re.search(r"\s*\[([^\]]*)\]\s*$", core)          # '[gap]': a source gap is marked in the table
            if m:
                flag, core = m[1].strip(), core[:m.start()].strip()
            m = re.search(r"\s*\(([^)]*)\)\s*$", core)           # '(Vishnu and Krishna)': a qualifier
            if m:
                label, core = m[1].strip(), core[:m.start()].strip()
            if book == "cc":
                d = parse_vref(core, LILA, "lila")
            elif book == "cb":
                d = parse_vref(core, LILA, "khanda")
            elif book == "cm":
                d = parse_cm(core)
            else:
                d = parse_ck(core)
            if d is None:
                unparsed.append((rid, book, kind, p))
                d = {"text": p, "level": "unparsed"}
            d["text"] = p                                                # verbatim cell text (annotations included)
            if label:
                d["label"] = label
            if flag:
                d["flag"] = flag
            refs.append({"kind": kind, **d})
    return refs


def main():
    doc = fitz.open(PDF)
    n = doc.page_count
    # --- contents page (page 2): the 18 section titles
    toc_text = doc[1].get_text().split("\n")
    sections = []
    for i, l in enumerate(toc_text):
        if re.fullmatch(r"\d\d", l.strip()) and i + 1 < len(toc_text) and not re.fullmatch(r"\d+", toc_text[i + 1].strip()):
            sections.append({"no": int(l), "title": toc_text[i + 1].strip()})
    sections = [s for s in sections if 1 <= s["no"] <= 18]
    seen = set(); sections = [s for s in sections if not (s["no"] in seen or seen.add(s["no"]))]
    entries, unparsed, col_check = [], [], set()
    for pi in range(2, n - 1):                   # pages 3 .. 45 (0-based 2 .. 44); page 46 = sources
        page = doc[pi]
        words = page.get_text("words")
        # column header check: the four 'CHAITANYA/CAITANYA' header words at y ~103
        hdr = sorted(round(w[0]) for w in words if 100 < w[1] < 108 and w[4] in ("CHAITANYA", "CAITANYA"))
        col_check.add(tuple(hdr))
        text = page.get_text()
        msec = re.search(r"\n(\d\d) ([^\n]+)\nEntries (\d{3})-(\d{3})", text) or re.search(r"\n(\d\d)\n([^\n]+)\nEntries (\d{3})-(\d{3})", text)
        sec_no = int(msec[1]) if msec else None
        spans = []
        for b in page.get_text("dict")["blocks"]:
            for l in b.get("lines", []):
                for s in l["spans"]:
                    if s["text"].strip():
                        spans.append((s["bbox"][0], s["bbox"][1], s["size"], s["text"], s["color"]))
        starts = sorted((y, x, t) for x, y, sz, t, c in spans if abs(sz - 8.0) < 0.2 and x < 45 and re.fullmatch(r"\d{3}", t.strip()) and y > 140)
        for k, (y0, _, rid) in enumerate(starts):
            # the id is set in a smaller font, so the row's own text starts ~1 px above it: cut 3 px above the id
            y1 = starts[k + 1][0] - 3 if k + 1 < len(starts) else 566
            row = [s for s in spans if y0 - 3 <= s[1] < y1]
            title, note = [], []
            cells = {b: {} for b in BOOKS}       # book -> {line y: [(x, text)]}
            for x, y, sz, t, c in row:
                if x < 255:
                    if abs(sz - 8.0) < 0.2 and t.strip() == rid:
                        continue
                    (title if sz > 9 else note).append((round(y), x, t))
                    continue
                for lo, hi, b in COLX:
                    if lo <= x < hi:
                        cells[b].setdefault(round(y), []).append((x, t))
            def join(items):
                lines = {}
                for y, x, t in sorted(items, key=lambda i: (i[0], i[1])):
                    lines.setdefault(y, []).append(t)
                return " ".join("".join(v).strip() if False else " ".join(s.strip() for s in v) for _, v in sorted(lines.items()))
            ent = {"id": rid.strip(), "section": sec_no, "title": re.sub(r"\s+", " ", join(title)).strip(),
                   "note": re.sub(r"\s+", " ", join(note)).strip(), "refs": {}}
            for b in BOOKS:
                lines = []
                for y, parts in sorted(cells[b].items()):
                    parts.sort()
                    # spans on one line: kind label span + text span (the text span starts with a space)
                    lines.append("".join(t for _, t in parts))
                ent["refs"][b] = cell_refs(b, lines, unparsed, ent["id"])
            entries.append(ent)
    notes = doc[n - 1].get_text()
    notes = re.sub(r"^.*?Sources & scope\n", "", notes, flags=re.S).strip()
    data = {"source": "Four Chaitanya Biographies — Pastime Comparison (20 Oct 2026)", "books": BOOKS, "sections": sections,
            "entries": entries, "notes": notes}
    os.makedirs(OUT, exist_ok=True)
    json.dump(data, open(os.path.join(OUT, "pastimes.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    with open(os.path.join(OUT, "pastimes_check.csv"), "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(["id", "section", "title", "note", "cc", "cb", "cm", "ck"])
        for e in entries:
            w.writerow([e["id"], e["section"], e["title"], e["note"]] + [" | ".join((r["kind"] + ": " if r["kind"] else "") + r["text"] for r in e["refs"][b]) for b in BOOKS])
    # ---------------- report
    print("column header x-positions per page (should be one distinct tuple):", col_check)
    print("entries:", len(entries), "ids continuous 001-268:", [e["id"] for e in entries] == [f"{i:03d}" for i in range(1, 269)])
    print("sections:", len(sections))
    from collections import Counter
    print("per section:", sorted(Counter(e["section"] for e in entries).items()))
    for b in BOOKS:
        rs = [r for e in entries for r in e["refs"][b]]
        print(b, "refs", len(rs), dict(Counter(r["kind"] or "indexed" for r in rs)), dict(Counter(r["level"] for r in rs)))
    print("unparsed cell texts:", len(unparsed))
    for u in unparsed:
        print("  ", u)
    print("entries with all four empty:", [e["id"] for e in entries if not any(e["refs"][b] for b in BOOKS)])
    print("entries with a note:", [e["id"] for e in entries if e["note"]])
    print("empty titles:", [e["id"] for e in entries if not e["title"]])


if __name__ == "__main__":
    main()
