"""Read every scraped sheet and write one clean document per line to out/docs.jsonl.

Document fields (all optional except c, t):
  c  collection key        t  title            r  reference ("BG 3.37")
  u  source URL            d  date (YYYY-MM-DD) p  place           a  audio URL
  h  chapter heading       dv verse in original script          tr transliteration
  sy word-for-word         tl translation      s  AI summary      g  AI tags (list)
  b  body (purport / transcript / letter text)
"""
import html
import json
import os
import re
from html.parser import HTMLParser

import openpyxl

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RAW = os.path.join(ROOT, "raw")
OUT = os.path.join(ROOT, "build", "out")

# Order here = order of documents (and of the filter list on the site).
COLLECTIONS = [
    # key, name, group
    ("bg", "Bhagavad-gītā As It Is", "Books"),
    ("sb", "Śrīmad-Bhāgavatam", "Books"),
    ("cc", "Śrī Caitanya-caritāmṛta", "Books"),
    ("noi", "Nectar of Instruction", "Books"),
    ("nod", "Nectar of Devotion", "Books"),
    ("kb", "Kṛṣṇa Book", "Books"),
    ("spl", "Prabhupāda-līlāmṛta (summaries)", "Books"),
    ("vr", "Vālmīki Rāmāyaṇa", "Other Scriptures"),
    ("lec-bg", "Bhagavad-gītā lectures", "Lectures"),
    ("lec-sb", "Śrīmad-Bhāgavatam lectures", "Lectures"),
    ("lec-cc", "Caitanya-caritāmṛta lectures", "Lectures"),
    ("lec-nod", "Nectar of Devotion lectures", "Lectures"),
    ("lec-iso", "Śrī Īśopaniṣad lectures", "Lectures"),
    ("lec-bs", "Brahma-saṁhitā lectures", "Lectures"),
    ("lec-gen", "Lectures & addresses", "Lectures"),
    ("lec-ad", "Appearance & disappearance days", "Lectures"),
    ("lec-init", "Initiation lectures", "Lectures"),
    ("lec-song", "Purports to songs", "Lectures"),
    ("lec-other", "Other recordings", "Lectures"),
    ("talk-conv", "Conversations", "Conversations & walks"),
    ("talk-walk", "Morning walks", "Conversations & walks"),
    ("talk-iv", "Interviews", "Conversations & walks"),
    ("letters", "Letters", "Letters"),
]

LECTURE_FILES = {
    "lec-bg": "BhagavatGita_Scrap_Summary_All.xlsx",
    "lec-sb": "Shrimad_Bhagavatam_Summary_Scrap_All.xlsx",
    "lec-cc": "CC_Summary_Scrap_All.xlsx",
    "lec-nod": "NOD_Scrap_Summary_All.xlsx",
    "lec-iso": "Ishopanishad_Summary_Scrap_full.xlsx",
    "lec-bs": "BrahamaSahmita_Summary_Scrap_full.xlsx",
    "lec-gen": "LectureAndAddress_Scrap_Summary_All.xlsx",
    "lec-ad": "AppreanceAndDisapereance_Summary_Scrap_full.xlsx",
    "lec-init": "Initiation_Summary_Scrap_full.xlsx",
    "lec-song": "Purport_Summary_Scrap_full.xlsx",
    "lec-other": "Others_Summary_Scrap_full.xlsx",
    "talk-conv": "Conversations_Scrap_Summary_All.xlsx",
    "talk-walk": "Walk_Scrap_Summary_All.xlsx",
    "talk-iv": "Interview_Summary_Scrap_full.xlsx",
}


# ---------- helpers ----------

class _H2T(HTMLParser):
    BLOCK = {"p", "div", "br", "h1", "h2", "h3", "h4", "li", "tr", "blockquote", "section"}
    SKIP = {"nav", "script", "style", "button", "header", "footer"}

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.out, self.skip = [], 0

    def handle_starttag(self, tag, attrs):
        if tag in self.SKIP:
            self.skip += 1
        elif tag in self.BLOCK:
            self.out.append("\n")

    def handle_endtag(self, tag):
        if tag in self.SKIP:
            self.skip = max(0, self.skip - 1)
        elif tag in self.BLOCK:
            self.out.append("\n")

    def handle_data(self, data):
        if not self.skip:
            self.out.append(data)


def h2t(s):
    if not s:
        return ""
    p = _H2T()
    p.feed(str(s))
    return clean("".join(p.out))


def clean(s):
    if s is None:
        return ""
    s = html.unescape(str(s)).replace("\r", "").replace("‌", "").replace("\xa0", " ")
    s = re.sub(r"[ \t]+", " ", s)
    s = re.sub(r" *\n *", "\n", s)
    s = re.sub(r"\n{2,}", "\n", s)
    return s.strip()


def strip_label(s, label):
    s = clean(s)
    return re.sub(rf"^\s*{label}\s*:?\s*", "", s, flags=re.I).strip()


# the AI that wrote summaries/tags sometimes failed and wrote an error message instead
AI_FAIL = re.compile(r"unable to access|could not be retrieved|provided (url|link|page)|please (verify|provide) the (url|link|article)|"
                     r"scraping restrictions|not able to access the|cannot access the (article|link|page|url)|page skeleton|"
                     r"visible article body|extractable article|webpage tool|retrieved content|no inline transcript|tool returned", re.I)
JUNK_TAG = re.compile(r"^(unable|access|error|webpage|scraping|site-scraping|inaccessible( page)?|link|missing article body|"
                      r"no_transcript|javascript|dynamic-loading|audio-player|audio-mp3|page skeleton|chapter detection failure|"
                      r"recommendation|transcription|inaccessible-page)$", re.I)


JUNK_WORD = re.compile(r"scrap(er|ing)|extraction|transcript[-_ ](unavailable|missing)|page[-_ ]shell|client[-_ ]side|site[-_ ]frame|"
                       r"audio[-_ ]only|mp3[-_ ]link|no[-_ ]transcript", re.I)


def summary_of(s):
    s = clean(s)
    return "" if AI_FAIL.search(s[:600]) else s


def tags_of(s):
    s = strip_label(s, "tags")
    if AI_FAIL.search(s):
        return []
    if sum(bool(JUNK_TAG.match(t.strip()) or JUNK_WORD.search(t)) for t in re.split(r"[,;\n]", s)) >= 2:  # tags describing a failed page read
        return []
    seen, out = set(), []
    for t in re.split(r"[,;\n]", s):
        t = t.strip(" .-*#\"'")
        if 1 < len(t) <= 60 and t.lower() not in seen:
            seen.add(t.lower())
            out.append(t)
    return out


MONTHS = {m: i + 1 for i, m in enumerate("jan feb mar apr may jun jul aug sep oct nov dec".split())}


def parse_date(s):
    s = clean(s)
    m = re.search(r"([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})", s)
    if m and m.group(1).lower() in MONTHS:
        return f"{m.group(3)}-{MONTHS[m.group(1).lower()]:02d}-{int(m.group(2)):02d}"
    m = re.search(r"([A-Za-z]{3})[a-z]*\.?,?\s+(\d{4})", s)
    if m and m.group(1).lower() in MONTHS:
        return f"{m.group(2)}-{MONTHS[m.group(1).lower()]:02d}"
    m = re.search(r"\b(19\d\d)\b", s)
    return m.group(1) if m else ""


def rows(path):
    wb = openpyxl.load_workbook(path, read_only=True)
    it = wb.worksheets[0].iter_rows(values_only=True)
    hdr = [str(h) if h is not None else f"col{i}" for i, h in enumerate(next(it))]
    for r in it:
        if not any(r):
            continue
        d = {}
        for i, v in enumerate(r):
            d[hdr[i] if i < len(hdr) else f"col{i}"] = v
        yield d


def body_text(s, drop_first=None):
    s = clean(s)
    if drop_first and s.lower().startswith(drop_first.lower()):
        s = s[len(drop_first):].lstrip(":\n ")
    return s


def put(docs, **kw):
    d = {k: v for k, v in kw.items() if v}
    if d.get("t"):
        docs.append(d)


# ---------- books ----------

def load_bg(docs):
    for r in rows(f"{RAW}/f3/BG_Book_Scrap_full.xlsx"):
        ref = clean(r.get("Title_1"))
        if not ref:
            continue
        ref = ref.replace("Bg.", "BG").strip()
        put(docs, c="bg", t=ref, r=ref, u=clean(r.get("Page_URL")),
            h=f"{clean(r.get('Chapter'))}: {clean(r.get('Chapter_Name'))}",
            dv=clean(r.get("Hindi")), tr=clean(r.get("English")), sy=clean(r.get("Synonyms")),
            tl=clean(r.get("Translation")), b=body_text(r.get("Purport"), "Purport"),
            s=summary_of(r.get("Summary")), g=tags_of(r.get("Tags")))


def load_sb(docs):
    for r in rows(f"{RAW}/f3/SB_Book_full.xlsx"):
        ref = clean(r.get("Text"))
        if not ref:
            continue
        ref = ref.replace("ŚB", "SB")
        put(docs, c="sb", t=ref, r=ref, u=clean(r.get("Page_URL")),
            h=f"{clean(r.get('Title'))} · {clean(r.get('Title1'))}",
            dv=clean(r.get("Text2")), tr=clean(r.get("sloka_english")), sy=clean(r.get("Sysnonyms")),
            tl=clean(r.get("Translation")), b=body_text(r.get("Purport"), "Purport"),
            s=summary_of(r.get("Summary")), g=tags_of(r.get("Tags")))


def load_cc(docs):
    for f in ["Ādi-līlā_Exch1.xlsx", "Madhya Lila.xlsx", "Antya Lila.xlsx"]:
        for r in rows(f"{RAW}/f3/CC/{f}"):
            ref = clean(r.get("Text"))
            if not ref:
                continue
            url = clean(r.get("Title_URL1"))
            m = re.search(r"/cc/(\w+)/(\d+)/", url)
            head = f"{ref.split()[1]}-līlā, Chapter {m.group(2)}" if m else ""
            put(docs, c="cc", t=ref, r=ref, u=url, h=head,
                dv=clean(r.get("Text2")), tr=clean(r.get("Text3")), sy=h2t(r.get("Field2")),
                tl=clean(r.get("Like")) or h2t(r.get("Field3")), b=clean(r.get("Text4")))


def load_noi(docs):
    for r in rows(f"{RAW}/f3/NOI.xlsx"):
        ref = clean(r.get("Text"))
        put(docs, c="noi", t=ref.replace("NOI", "Nectar of Instruction, Text"), r=ref, u=clean(r.get("Page_URL")),
            dv=h2t(r.get("Field")), tr=h2t(r.get("Field1")), sy=h2t(r.get("Field2")),
            tl=clean(r.get("Text1")), b=body_text(h2t(r.get("Field3")), "Purport"),
            s=summary_of(r.get("Summary")), g=tags_of(r.get("Tags")))


def load_nod(docs):
    for r in rows(f"{RAW}/f3/NOD_book.xlsx"):
        body = clean(r.get("Field2"))
        body = re.sub(r"^Default View\nDual Language View\n", "", body)
        put(docs, c="nod", t=clean(r.get("Title")), u=clean(r.get("Title_URL")),
            b=body, s=summary_of(r.get("Summary")), g=tags_of(r.get("Tags")))


def load_kb(docs):
    for r in rows(f"{RAW}/f3/Kṛṣṇa, the Supreme Personality of Godhead.xlsx"):
        ch = clean(r.get("Chapter"))
        body = h2t(r.get("Purport"))
        # drop breadcrumb / heading lines that repeat the title
        body = re.sub(r"^(Default View\nDual Language View\n)?(Chapter \d+\n)?", "", body)
        title = clean(r.get("Title"))
        if body.startswith(title):
            body = body[len(title):].lstrip()
        lines = [l for l in body.split("\n") if l not in ("Library", "»") and not l.startswith("Library »")]
        while lines and re.fullmatch(r"(?i)(chapter \d+\s*){1,2}", lines[-1].strip()):
            lines.pop()
        while lines and re.fullmatch(r"(?i)chapter \d+", lines[0].strip()):
            lines.pop(0)
        put(docs, c="kb", t=f"{ch}: {clean(r.get('Title'))}", r=ch.replace("Chapter", "KB"),
            u=clean(r.get("Page_URL")), b="\n".join(lines), s=summary_of(r.get("Summary")), g=tags_of(r.get("Tags")))


def load_spl(docs):
    for f in ["Lilamrit One.xlsx", "Lilamrit Two .xlsx"]:
        for r in rows(f"{RAW}/f3/Lilamrit/{f}"):
            put(docs, c="spl", t=f"{clean(r.get('Chapter')).title()}: {clean(r.get('title'))}".strip(": "),
                u=clean(r.get("Page_URL")), s=summary_of(r.get("col3")), g=tags_of(r.get("col4")))


def load_vr(docs):
    """Vālmīki Rāmāyaṇa, made by build/ramayana_ingest.py (one passage per śloka)."""
    path = f"{OUT}/ramayana_docs.jsonl"
    pm = json.load(open(f"{OUT}/ramayana_pdfmap.json")) if os.path.exists(f"{OUT}/ramayana_pdfmap.json") else {}
    if os.path.exists(path):
        for l in open(path):
            d = json.loads(l)
            if d["r"] in pm:
                d["pdf"], d["pdfp"] = pm[d["r"]]
            docs.append(d)


def load_letters(docs):
    out = []
    for r in rows(f"{RAW}/f3/Letters.xlsx"):
        dated = strip_label(r.get("Text"), "dated")
        body = clean(r.get("Field1"))
        # body repeats "Letter to / Dated / Location / Letter to" header lines; drop them
        lines = body.split("\n")
        while lines and re.match(r"^(Letter to|Dated|Location)\s*:", lines[0]):
            lines.pop(0)
        # the scrape also copied vedabase's "← previous / next →" letter buttons at the end
        while lines and re.match(r"^Letters? to\s*:", lines[-1]):
            lines.pop()
        out.append(dict(c="letters", t=clean(r.get("Title")), u=clean(r.get("Page_URL")),
                        d=parse_date(dated), p=strip_label(r.get("Text1"), "location"),
                        b="\n".join(lines), s=summary_of(r.get("summary")), g=tags_of(r.get("tags"))))
    out.sort(key=lambda d: d.get("d") or "9999")
    for d in out:
        put(docs, **d)


# ---- lecture IDs for the "Listen Now" link come only from data/lectures_ids.csv (column ID).
# A lecture gets an ID only when exactly one CSV row matches; nothing is guessed.
LECTURE_CSV = os.path.join(ROOT, "data", "lectures_ids.csv")
_ids = None
_unmatched = []


def _n(s):
    return re.sub(r"\s+", " ", clean(s or "")).strip()


def _th(s):
    import hashlib
    s = _n(s)
    return hashlib.sha1(s.encode()).hexdigest() if s else None


def lecture_id(r):
    """Match a sheet row to the CSV: same Page_URL (mp3/page address) + same title/date/place line;
    if two CSV rows share that key, the one with the identical transcript; else same title line + identical
    transcript. Returns the CSV ID or None."""
    global _ids
    if _ids is None:
        import csv
        from collections import defaultdict
        _ids = (defaultdict(list), defaultdict(list))
        if os.path.exists(LECTURE_CSV):
            for row in csv.DictReader(open(LECTURE_CSV, encoding="utf-8-sig")):
                _ids[0][(_n(row["Page_URL"]), _n(row["Field"]))].append(row)
                _ids[1][(_n(row["Field"]), _th(row["Purport"]))].append(row)
    url, fld, t = _n(r.get("Audio_URL") or r.get("Page_URL")), _n(r.get("Field")), _th(r.get("Purport"))
    hits = _ids[0].get((url, fld), [])
    if len(hits) > 1:
        hits = [h for h in hits if _th(h["Purport"]) == t]
    if len(hits) != 1 and t:
        hits = _ids[1].get((fld, t), [])
    if len(hits) == 1:
        return hits[0]["ID"].strip()
    _unmatched.append([fld, url, len(hits)])
    return None


def load_lectures(docs, key, fname):
    out = []
    for r in rows(f"{RAW}/f1/{fname}"):
        audio = clean(r.get("Audio_URL") or r.get("Page_URL"))
        out.append(dict(c=key, t=clean(r.get("Title")), u=clean(r.get("Title_URL")),
                        d=parse_date(r.get("Date")), p=strip_label(r.get("Location"), "location"),
                        a=audio if audio.lower().endswith(".mp3") else "",
                        b=clean(r.get("Purport")), s=summary_of(r.get("Article Summary Summary")),
                        lid=lecture_id(r) if clean(r.get("Title")) else None,
                        g=tags_of(r.get("Tags"))))
    out.sort(key=lambda d: d.get("d") or "9999")
    for d in out:
        put(docs, **d)


def main():
    os.makedirs(OUT, exist_ok=True)
    docs = []
    loaders = {"bg": load_bg, "sb": load_sb, "cc": load_cc, "noi": load_noi, "nod": load_nod,
               "kb": load_kb, "spl": load_spl, "vr": load_vr, "letters": load_letters}
    for key, name, _ in COLLECTIONS:
        n0 = len(docs)
        if key in loaders:
            loaders[key](docs)
        else:
            load_lectures(docs, key, LECTURE_FILES[key])
        print(f"{key:10} {len(docs) - n0:6}  {name}")
    # ācārya commentaries from the Acharyas Folio PDF (made by build/pdf_ingest.py), after the letters
    colls = list(COLLECTIONS)
    if os.path.exists(f"{OUT}/pdf_docs.jsonl"):
        pdf_colls = json.load(open(f"{OUT}/pdf_collections.json"))
        by = {}
        for l in open(f"{OUT}/pdf_docs.jsonl"):
            d = json.loads(l)
            by.setdefault(d["c"], []).append(d)
        for key, name, group in pdf_colls:
            docs.extend(by.get(key, []))
            colls.append((key, name, group))
            print(f"{key:10} {len(by.get(key, [])):6}  {name}")
    # the three Caitanya biographies, one passage per verse / per page (build/cb_ingest.py, ck_ingest.py, cm_ingest.py): appended LAST,
    # so no existing doc id moves. Their "r" (CB Ādi 2.3, CK 1.2.3, CM p. 52) gives refs.json entries for the verse lookup (CB 1.2.3 …).
    for key, name, group in [("cb", "Śrī Caitanya-bhāgavata", "Books"), ("ck", "Śrī Kṛṣṇa Caitanya Carita Mahā-kāvya", "Books"), ("cm", "Śrī Caitanya-maṅgala", "Books"),
                       ("katha", "Śrī Kṛṣṇa Kathāmṛta Bindu — Article Collection", "Articles"), ("pune", "Pune Stories", "Articles")]:
        path = f"{OUT}/{key}_docs.jsonl"
        if os.path.exists(path):
            ds = [json.loads(l) for l in open(path, encoding="utf-8")]
            docs.extend(ds)
            colls.append((key, name, group))
            print(f"{key:10} {len(ds):6}  {name}")
    with open(f"{OUT}/docs.jsonl", "w") as f:
        for d in docs:
            f.write(json.dumps(d, ensure_ascii=False) + "\n")
    import csv as _csv
    with open(f"{OUT}/lecture_id_unmatched.csv", "w", newline="") as f:
        w = _csv.writer(f)
        w.writerow(["title / date / place", "page or mp3 address", "csv rows matched"])
        w.writerows(_unmatched)
    print("lectures without a CSV ID:", len(_unmatched))
    with open(f"{OUT}/collections.json", "w") as f:
        json.dump(colls, f, ensure_ascii=False)
    print("total", len(docs))


if __name__ == "__main__":
    main()
