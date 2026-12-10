"""Turn "Acharyas Folio.pdf" (29,578 pages) into documents for the search site.

Writes out/pdf_docs.jsonl (same fields as ingest.py, plus pg = page label, pp = first PDF
page index) and out/pdf_collections.json.

The PDF text uses the legacy "Balaram" font (Kåñëa = Kṛṣṇa), converted here to Unicode.
Sanskrit verses printed in legacy Devanagari fonts come out as garbage
("TaaNSaMaq+Ya Sa k-aENTaeYa") and are dropped; the transliterated verse is kept.

Page text is cached in out/pdf_pages.json (text extraction alone takes ~90 s).
"""
import json
import os
import re
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PDF = os.path.join(ROOT, "raw", "f2", "Acharyas Folio.pdf")
OUT = os.path.join(ROOT, "build", "out")
CACHE = os.path.join(OUT, "pdf_pages.json")
SRC = "https://drive.google.com/file/d/1AfRj0sKxJJ-vARniA56rfWP9IwFbRCa9/view"
GROUP = "Ācārya commentaries"
MAX_DOC = 60_000

# (key, name, first page, end page) — 0-based PDF page indexes, found by page-number resets
PARTS = [
    ("com-bg", "Bhagavad-gītā with Viśvanātha & Baladeva commentaries", 0, 1862),
    ("com-sb", "Śrīmad-Bhāgavatam with ācārya commentaries", 1862, 22602),
    ("com-gc", "Gopāla-campū (Śrīla Jīva Gosvāmī)", 22602, 22929),
    ("com-garga", "Śrī Garga-saṁhitā", 22929, 25611),
    ("com-hv", "Harivaṁśa (Sanskrit & English)", 25611, None),
]

BALARAM = str.maketrans({
    "ä": "ā", "Ä": "Ā", "é": "ī", "É": "Ī", "ü": "ū", "Ü": "Ū", "å": "ṛ", "Å": "Ṛ", "è": "ṝ",
    "ì": "ṅ", "Ì": "Ṅ", "ï": "ñ", "Ï": "ñ", "ö": "ṭ", "Ö": "Ṭ", "ò": "ḍ", "Ò": "Ḍ", "ë": "ṇ",
    "Ë": "Ṇ", "ç": "ś", "Ç": "Ś", "ñ": "ṣ", "Ñ": "Ṣ", "à": "ṁ", "À": "Ṁ", "ù": "ḥ", "Ù": "Ḥ",
    "ÿ": "ḷ",
})

# characters that only occur in legacy-Devanagari-font garbage
_GARB_CH = set("$\"&*+{}@<>~|^`\\_[]¢‡™Û·ºª‰§æø÷ƒ•˜ß›„»Œ¸µ°«£¥¤ÆÂÁÈÊÔÕÚÃœõêíôâã")
_MIDCAP = re.compile(r"[a-zäéüåèìïöòëçñàùÿ][A-Z]")
_PAREN_IN = re.compile(r"[A-Za-z]\(")


def garbled(line):
    toks = line.split()
    if not toks:
        return False
    bad = 0
    for t in toks:
        core = t.strip(".,;:!?'’‘“”()[]\"")
        if (any(c in _GARB_CH for c in core) or _MIDCAP.search(core) or _PAREN_IN.search(t)
                or re.search(r"(aA|Aa|Ae|aE|AE|aI|Yaa|Saa)", core)):
            bad += 1
    if re.search(r"\)\)\s*\d+\s*\)\)|\s\)\s*$|\)\s*\)\s*$", line):
        return True
    # "Wv", "Wk-" etc. are vowel signs of the legacy font, never real words
    bad += sum(1 for t in toks if re.match(r"^W[a-z\-]", t) or t.endswith(":") and _MIDCAP.search(line))
    return bad / len(toks) >= 0.34


def load_pages():
    if os.path.exists(CACHE):
        return json.load(open(CACHE))
    import fitz
    d = fitz.open(PDF)
    pages = [d[i].get_text() for i in range(d.page_count)]
    json.dump(pages, open(CACHE, "w"), ensure_ascii=False)
    return pages


STATS = {"dropped": 0, "examples": []}


KEEP_MARK = re.compile(r"^\d{1,2}\.\d{1,3}\.[\d\-]+[a-z]?(?:N(?:\d+N)?)? (?:@tr|#dvn)$")


def page_lines(pages, i):
    """Clean lines of one page: no page number, no garbage, Balaram converted."""
    out = []
    lines = pages[i].split("\n")
    if lines and re.fullmatch(r"\s*\d+\s*", lines[0]):
        lines = lines[1:]
    for ln in lines:
        s = ln.strip()
        if not s:
            continue
        # verse/translation markers ("9.18.36 #dvn", "09.18.36N @tr") look odd but carry structure
        if not KEEP_MARK.match(s) and garbled(s):
            STATS["dropped"] += 1
            if len(STATS["examples"]) < 400:
                STATS["examples"].append(s)
            continue
        out.append(re.sub(r"\s+", " ", s.translate(BALARAM)))
    return out


def printed(pages, i):
    m = re.match(r"\s*(\d+)\s*\n", pages[i])
    return m.group(1) if m else ""


def pg_label(pages, a, b):
    pa, pb = printed(pages, a), printed(pages, b)
    if b > a:
        return f"PDF pages {a + 1}–{b + 1}" + (f" (printed pp. {pa}–{pb})" if pa and pb else "")
    return f"PDF page {a + 1}" + (f" (printed p. {pa})" if pa else "")


HEAD = re.compile(
    r"^(Bg \d+\.\d+.*|Translation \d+\.\d+.*|(VCT|BV) (Translation|Purport|Introduction).*|Purport \d+\.\d+.*|"
    r"PURPORT|COMMENTARY|TRANSLATION|Chapter Summary|Chapter \w+(-\w+)?|Canto \w+.*|Text \d+.*|"
    r"(Jiva|Sanatana) Goswami - [\d.\-]+|Visvanatha Cakravarti Thakura - [\d.\-]+|"
    r"(Śrīdhara|Sridhara) Svāmī - [\d.\-]+|ADDITIONAL NOTES.*|Summary of the Tenth Canto|"
    r"Viśvanātha Cakravartī Ṭhākura — translation|Purport \(Śrīla Prabhupāda\)|Commentary)$")
END = re.compile(r"[.!?:;”\"’)\]|]$|\|\|[\d\-]*$")


def paragraphs(lines):
    """Join wrapped lines into paragraphs; headings stay on their own line."""
    out = []
    for s in lines:
        if out and not HEAD.match(s) and not HEAD.match(out[-1]) and not END.search(out[-1]) \
                and len(out[-1]) > 25:
            out[-1] = out[-1] + ("" if out[-1].endswith("-") else " ") + s
        else:
            out.append(s)
    return out


def split_big(doc, docs):
    b = doc.get("b", "")
    if len(b) <= MAX_DOC:
        docs.append(doc)
        return
    paras, chunks, cur = b.split("\n"), [], ""
    for p in paras:
        if cur and len(cur) + len(p) > MAX_DOC:
            chunks.append(cur)
            cur = ""
        cur += ("\n" if cur else "") + p
    chunks.append(cur)
    for k, ch in enumerate(chunks):
        d = dict(doc, b=ch)
        if k:
            d["t"] = f"{doc['t']} (part {k + 1})"
            for f in ("tr", "sy", "tl"):
                d.pop(f, None)
        docs.append(d)


def is_syn(s):
    return "—" in s and (";" in s or s.endswith("."))


def verse_parts(lines):
    """lines after a verse marker -> (translit, synonyms, rest). Garbage already removed."""
    i, tr, sy = 0, [], []
    while i < len(lines) and not is_syn(lines[i]) and not HEAD.match(lines[i]) and len(tr) < 12:
        tr.append(lines[i])
        i += 1
    if i < len(lines) and is_syn(lines[i]):
        while i < len(lines):
            sy.append(lines[i])
            i += 1
            if sy[-1].endswith(".") and not sy[-1].endswith("etc."):
                break
    else:  # no word-for-word found: what we took as translit is ordinary text
        i, tr = 0, []
    return tr, " ".join(sy).replace("—", " — ").replace("  ", " "), lines[i:]


# ---------------------------------------------------------------- Bhagavad-gītā
BG_TITLE = "with the commentaries of Viśvanātha Cakravartī Ṭhākura & Baladeva Vidyābhūṣaṇa"


def do_bg(pages, a, b, docs):
    key = "com-bg"
    # flatten lines with their page index
    L = [(i, s) for i in range(a, b) for s in page_lines(pages, i)]
    starts = []
    chapter = ""
    for j, (i, s) in enumerate(L):
        if re.fullmatch(r"Bg \d+\.\d+(-\d+)?(, Bg [\d.\-]+)*", s):
            starts.append(j)
    # front matter before the first verse: split at known headings
    FRONT = {"Setting the Scene", "Dedication", "Preface", "Introduction", "VCT Introduction", "BV Introduction"}
    cur, cur_t, cur_p = [], "Setting the Scene", L[0][0]
    for j in range(0, starts[0]):
        i, s = L[j]
        if s in FRONT and j > 30:  # skip the table of contents on page 1
            if cur:
                split_big(dict(c=key, t=f"Bhagavad-gītā — {cur_t}", u=SRC, b="\n".join(paragraphs(cur)),
                               pg=pg_label(pages, cur_p, i), pp=cur_p), docs)
            cur, cur_t, cur_p = [], s, i
        elif not re.match(r"^Chapter \d+$", s):
            cur.append(s)
    if cur:
        split_big(dict(c=key, t=f"Bhagavad-gītā — {cur_t}", u=SRC, b="\n".join(paragraphs(cur)),
                       pg=pg_label(pages, cur_p, L[starts[0]][0]), pp=cur_p), docs)

    for n, j in enumerate(starts):
        end = starts[n + 1] if n + 1 < len(starts) else len(L)
        i0, head = L[j]
        body = [s for _, s in L[j + 1:end]]
        # a chapter heading at the end belongs to the next verse
        nxt = []
        for k in range(len(body) - 1, max(len(body) - 6, -1), -1):
            if re.match(r"^Chapter \d+$", body[k]):
                nxt = body[k:]
                body = body[:k]
                break
        ref = "BG " + head.split(",")[-1].strip()[3:] if "," in head else "BG " + head[3:]
        tr, sy, rest = verse_parts(body)
        tl, other, k = "", [], 0
        while k < len(rest):
            if re.match(r"^Translation \d", rest[k]):
                k += 1
                buf = []
                while k < len(rest) and not HEAD.match(rest[k]):
                    buf.append(rest[k]); k += 1
                tl = " ".join(buf)
                continue
            other.append(rest[k]); k += 1
        ch = re.match(r"BG (\d+)\.", ref)
        split_big(dict(c=key, t=f"{ref} — {BG_TITLE}", r=ref, u=SRC, h=f"Chapter {ch.group(1)}" if ch else "",
                       tr="\n".join(tr), sy=sy, tl=tl, b="\n".join(paragraphs(other)),
                       pg=pg_label(pages, i0, L[end - 1][0]), pp=i0), docs)
        for s in nxt:
            if s.startswith("Chapter "):
                chapter = s


# ---------------------------------------------------------------- Śrīmad-Bhāgavatam
SB_MARK = re.compile(r"^(\d{1,2})\.(\d{1,3})\.(\d{1,3}(?:-\d{1,3})?) #dvn$")
TR_MARK = re.compile(r"^\d{1,2}\.\d{1,3}\.[\d\-]+ @tr$")
VCT_MARK = re.compile(r"^[\d.]+N(\d+N)? @tr$")


def do_sb(pages, a, b, docs):
    key = "com-sb"
    L = [(i, s) for i in range(a, b) for s in page_lines(pages, i)]
    starts = [j for j, (_, s) in enumerate(L) if SB_MARK.match(s)]
    canto_of = lambda j: int(SB_MARK.match(L[j][1]).group(1))

    def chunk_docs(lo, hi, title):
        """text between verses (canto intros, chapter summaries) -> ~2-page docs"""
        if hi <= lo:
            return
        buf, p0 = [], L[lo][0]
        for j in range(lo, hi):
            i, s = L[j]
            buf.append(s)
            if i - p0 >= 2 or j == hi - 1:
                text = "\n".join(paragraphs(buf))
                if len(text) > 300:
                    split_big(dict(c=key, t=title, u=SRC, b=text, pg=pg_label(pages, p0, i), pp=p0), docs)
                buf, p0 = [], (L[j + 1][0] if j + 1 < hi else i)

    chunk_docs(0, starts[0], "Śrīmad-Bhāgavatam — introduction")
    for n, j in enumerate(starts):
        end = starts[n + 1] if n + 1 < len(starts) else len(L)
        m = SB_MARK.match(L[j][1])
        ref = f"SB {int(m.group(1))}.{int(m.group(2))}.{m.group(3).lstrip('0') or '0'}"
        body = [s for _, s in L[j + 1:end]]
        tr, sy, rest = verse_parts(body)
        # Prabhupāda's translation: up to "@tr"/PURPORT/COMMENTARY/commentator heading
        tl_buf, other, k = [], [], 0
        if rest and TR_MARK.match(rest[0]):  # canto-10 style: marker comes first
            k = 1
        while k < len(rest) and not (HEAD.match(rest[k]) or VCT_MARK.match(rest[k]) or TR_MARK.match(rest[k])):
            tl_buf.append(rest[k]); k += 1
        for s in rest[k:]:
            if VCT_MARK.match(s):
                other.append("Viśvanātha Cakravartī Ṭhākura — translation")
            elif TR_MARK.match(s):
                continue
            elif s == "COMMENTARY":
                other.append("Commentary")
            elif s == "PURPORT":
                other.append("Purport (Śrīla Prabhupāda)")
            else:
                other.append(s)
        # a chapter heading just before the next verse marker is context, not body text
        split_big(dict(c=key, t=f"{ref} — with ācārya commentaries", r=ref, u=SRC,
                       h=f"Canto {int(m.group(1))}, Chapter {int(m.group(2))}",
                       tr="\n".join(tr), sy=sy, tl=" ".join(tl_buf), b="\n".join(paragraphs(other)),
                       pg=pg_label(pages, L[j][0], L[end - 1][0]), pp=L[j][0]), docs)


# ---------------------------------------------------------------- other works: ~2-page chunks
def do_chunks(pages, key, name, a, b, docs, head_re):
    head = ""
    for p0 in range(a, b, 2):
        p1 = min(p0 + 2, b)
        lines = []
        for i in range(p0, p1):
            for s in page_lines(pages, i):
                if head_re.match(s):
                    head = s
                lines.append(s)
        text = "\n".join(paragraphs(lines))
        if len(text) < 200:
            continue
        label = f"{name} — {head}" if head else name
        split_big(dict(c=key, t=f"{label} · p. {printed(pages, p0) or p0 + 1}", u=SRC, h=head, b=text,
                       pg=pg_label(pages, p0, p1 - 1), pp=p0), docs)


def main():
    t0 = time.time()
    pages = load_pages()
    docs, colls = [], []
    for key, name, a, b in PARTS:
        b = b or len(pages)
        n0 = len(docs)
        if key == "com-bg":
            do_bg(pages, a, b, docs)
        elif key == "com-sb":
            do_sb(pages, a, b, docs)
        elif key == "com-gc":
            do_chunks(pages, key, "Gopāla-campū", a, b, docs,
                      re.compile(r"^(First|Second) Campū$|^\w+ Chapter$|^Song \d+.*$|^Sri .*parva$"))
        elif key == "com-garga":
            do_chunks(pages, key, "Garga-saṁhitā", a, b, docs, re.compile(r"^Canto \w+$|^Chapter \w+(-\w+)?$"))
        else:
            do_chunks(pages, key, "Harivaṁśa", a, b, docs,
                      re.compile(r"^(I|II|III) - [\w ]{3,30}[Pp]arva$"))
        colls.append([key, name, GROUP])
        mb = sum(len(json.dumps(d, ensure_ascii=False)) for d in docs[n0:]) / 1e6
        print(f"{key:10} {len(docs) - n0:6} docs  {mb:5.1f} MB  {name}")
    with open(f"{OUT}/pdf_docs.jsonl", "w") as f:
        for d in docs:
            f.write(json.dumps({k: v for k, v in d.items() if v not in ("", None, [])}, ensure_ascii=False) + "\n")
    json.dump(colls, open(f"{OUT}/pdf_collections.json", "w"), ensure_ascii=False)
    json.dump(STATS["examples"], open(f"{OUT}/pdf_dropped_examples.json", "w"), ensure_ascii=False, indent=0)
    print(f"total {len(docs)} docs, dropped garbled lines {STATS['dropped']}, {time.time() - t0:.0f}s")


if __name__ == "__main__":
    main()
