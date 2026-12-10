"""Turn downloaded Vālmīki Rāmāyaṇa sarga pages (raw/ramayana) into one document per śloka:
out/ramayana_docs.jsonl (same schema as ingest.py) + out/ramayana_collections.json.

Sanskrit verses are shown in Devanagari plus generated IAST (so śloka search works). Word meanings
(ITRANS in the source) are converted to IAST. The translation's authors are credited on every verse."""
import html
import json
import os
import re
import sys

sys.path.insert(0, os.path.dirname(__file__))
from ingest import h2t, clean  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RAW = os.path.join(ROOT, "raw", "ramayana")
OUT = os.path.join(ROOT, "build", "out")
CREDIT = "English translation, word meanings and notes: Desiraju Hanumanta Rao & K. M. K. Murthy (valmikiramayan.net)"
KANDAS = [("baala", 1, "Bāla Kāṇḍa"), ("ayodhya", 2, "Ayodhyā Kāṇḍa"), ("aranya", 3, "Araṇya Kāṇḍa"),
          ("kish", 4, "Kiṣkindhā Kāṇḍa"), ("sundara", 5, "Sundara Kāṇḍa"), ("yuddha", 6, "Yuddha Kāṇḍa")]

# ---------- Devanagari -> IAST (Sanskrit: inherent 'a' kept)
V = {"अ": "a", "आ": "ā", "इ": "i", "ई": "ī", "उ": "u", "ऊ": "ū", "ऋ": "ṛ", "ॠ": "ṝ", "ऌ": "ḷ", "ए": "e", "ऐ": "ai", "ओ": "o", "औ": "au"}
MT = {"ा": "ā", "ि": "i", "ी": "ī", "ु": "u", "ू": "ū", "ृ": "ṛ", "ॄ": "ṝ", "ॢ": "ḷ", "े": "e", "ै": "ai", "ो": "o", "ौ": "au"}
C = {"क": "k", "ख": "kh", "ग": "g", "घ": "gh", "ङ": "ṅ", "च": "c", "छ": "ch", "ज": "j", "झ": "jh", "ञ": "ñ", "ट": "ṭ", "ठ": "ṭh",
     "ड": "ḍ", "ढ": "ḍh", "ण": "ṇ", "त": "t", "थ": "th", "द": "d", "ध": "dh", "न": "n", "प": "p", "फ": "ph", "ब": "b", "भ": "bh",
     "म": "m", "य": "y", "र": "r", "ल": "l", "व": "v", "श": "ś", "ष": "ṣ", "स": "s", "ह": "h", "ळ": "ḷ"}
O = {"ं": "ṁ", "ः": "ḥ", "ँ": "m̐", "ऽ": "'", "्": "", "।": "|", "॥": "||"}


def deva2iast(s):
    out, ch = [], list(s)
    i = 0
    while i < len(ch):
        c = ch[i]
        nx = ch[i + 1] if i + 1 < len(ch) else ""
        if c in C:
            out.append(C[c])
            if nx == "्":
                i += 2
                continue
            if nx in MT:
                out.append(MT[nx])
                i += 2
                continue
            out.append("a")
        elif c in V:
            out.append(V[c])
        elif c in O:
            out.append(O[c])
        elif "०" <= c <= "९":
            out.append(str(ord(c) - 0x966))
        else:
            out.append(c)
        i += 1
    return "".join(out)


# ---------- ITRANS (as used on the site) -> IAST
ITR = [("R^i", "ṛ"), ("R^I", "ṝ"), ("L^i", "ḷ"), ("j~n", "jñ"), ("~N", "ṅ"), ("~n", "ñ"), ("aa", "ā"), ("ii", "ī"), ("uu", "ū"),
       ("Ch", "ch"), ("ch", "c"), ("Th", "ṭh"), ("Dh", "ḍh"), ("Sh", "ṣ"), ("sh", "ś"), ("A", "ā"), ("I", "ī"), ("U", "ū"),
       ("T", "ṭ"), ("D", "ḍ"), ("N", "ṇ"), ("H", "ḥ"), ("M", "ṁ"), (".n", "ṁ"), (".a", "'")]


def itrans2iast(w):
    out, i = [], 0
    while i < len(w):
        for a, b in ITR:
            if w.startswith(a, i):
                out.append(b)
                i += len(a)
                break
        else:
            out.append(w[i])
            i += 1
    return "".join(out)


def pratipada(raw_html):
    """'<em>tapasvii</em> = The ascetic; ...' -> 'tapasvī — The ascetic; ...'"""
    s = re.sub(r"<em>\s*([^<]*?)\s*</em>", lambda m: "\x01" + itrans2iast(html.unescape(m.group(1))) + "\x02", raw_html)
    s = clean(re.sub(r"<[^>]+>", " ", s))
    s = re.sub(r"^\s*\d+\.\s*", "", s.replace("\x01", "").replace("\x02", ""))
    s = re.sub(r"\s*=\s*", " — ", s)
    return re.sub(r"\s+", " ", s).strip()


VERSE_NO = re.compile(r"\|\|\s*([०-९\d]+)\s*[-–]\s*([०-९\d]+)\s*[-–]\s*([०-९\d,\s\-–]+)\s*$")  # kept for reference
DIG = str.maketrans("०१२३४५६७८९", "0123456789")
MARK = re.compile(r"\|{0,2}\s*\d+\s*[-–]\s*\d+\s*[-–]\s*(\d+)(?:\s*[,\-–]\s*(\d+))*")


def parse_sarga(path, kno, kname, sarga, url):
    """The page marks every verse with <a name="VerseN">; one block per anchor (a block may hold 2+ ślokas)."""
    s = open(path, "rb").read().decode("utf-8", "ignore")
    s = re.sub(r"<audio.*?</audio>", "", s, flags=re.S)
    parts = re.split(r'<a\s+name="?Verse(\d+)"?[^>]*>', s)
    loose = len(parts) < 3            # a few pages (Yuddha 90-99) have no verse anchors: split at each verse box
    if loose:
        bits = re.split(r'<p\s+class="?verloc"?[^>]*>', s)
        parts = [bits[0]]
        for i, b in enumerate(bits[1:], 1):
            parts += [str(i), b]
    docs = []
    run_start = None          # several anchors in a row (Verse21..Verse25) can precede one block of verses
    for k in range(1, len(parts) - 1, 2):
        anchor, block = int(parts[k]), parts[k + 1]
        if run_start is None:
            run_start = anchor
        d = {"c": "vr", "h": f"{kname} · Sarga {sarga}", "cr": CREDIT}
        dv, sy, tl, com = [], [], [], []
        for m in re.finditer(r'<p\s+class="?(\w+)"?[^>]*>(.*?)</p>', block, flags=re.S | re.I):
            cls, inner = m.group(1), m.group(2)
            if cls == "SanSloka":
                t = h2t(inner).strip()
                if t:
                    dv.append(t)
            elif cls == "pratipada":
                sy.append(pratipada(inner))
            elif cls == "tat":
                tl.append(re.sub(r"\s*\[\s*\d+[-–]\d+[-–][\d,\s\-–]+\]\s*$", "", h2t(inner)).strip())
            elif cls == "comment":
                com.append(h2t(inner))
        if not dv:
            continue
        first, run_start = run_start, None
        # stop at the sarga's closing line; anything after it is an appendix quoting other kāṇḍas
        for i, t in enumerate(dv):
            j = t.find("इति वाल्मीकि")
            if j >= 0:
                end = t.find("||", j)
                dv = dv[:i] + [t[: end + 2 if end >= 0 else len(t)]]
                break
        # the Gāyatrī-Rāmāyaṇa appendix after the last verse ("१. त - ...") is not part of the verse
        lines, keep = "\n".join(dv).split("\n"), []
        for ln in lines:
            if re.match(r"^\s*[०-९\d]+\.\s*\S{1,3}\s*-", ln):
                break
            keep.append(ln)
        dv = ["\n".join(keep)] if keep else dv
        text = "\n".join(dv).translate(DIG)
        nums = []
        for m in MARK.finditer(text):
            xs = [int(x) for x in re.findall(r"\d+", m.group(0))]
            if (xs[0], xs[1]) in ((kno, sarga), (sarga, kno)):   # only marks of this kāṇḍa and sarga (some pages write sarga-kāṇḍa)
                nums += xs[2:]
        nums = sorted(n for n in set(nums) if loose or first - 1 <= n <= anchor + 8) or [anchor]
        num = str(nums[0]) if len(nums) == 1 else f"{nums[0]}-{nums[-1]}"
        dvt = "\n".join(dv)
        dvt = re.sub(r"\|{0,2}\s*[०-९\d]+\s*[-–]\s*[०-९\d]+\s*[-–]\s*[०-९\d,\s\-–]*[०-९\d]", "||", dvt)
        dvt = re.sub(r"\|\|\s*\|\|", "||", dvt)
        dvt = re.sub(r"\n\s*(\|\|?)\s*(?=\n|$)", r" \1", dvt)
        d.update(r=f"Rāmāyaṇa {kno}.{sarga}.{num}", t=f"Rāmāyaṇa {kno}.{sarga}.{num}", dv=dvt.strip(),
                 sy="; ".join(x for x in sy if x), tl=" ".join(x for x in tl if x), b="\n".join(x for x in com if x))
        d["tr"] = "\n".join(re.sub(r"\s*\|+\s*", " ", deva2iast(l)).strip() for l in d["dv"].split("\n"))
        docs.append({k2: v for k2, v in d.items() if v})
    return docs


def main():
    out = []
    for kdir, kno, kname in KANDAS:
        files = sorted((int(f[:-5]), f) for f in os.listdir(f"{RAW}/{kdir}") if f.endswith(".html")) if os.path.isdir(f"{RAW}/{kdir}") else []
        n0 = len(out)
        for sarga, f in files:
            url = open(f"{RAW}/{kdir}/{f}.url").read().strip() if os.path.exists(f"{RAW}/{kdir}/{f}.url") else ""
            out.extend(parse_sarga(f"{RAW}/{kdir}/{f}", kno, kname, sarga, url))
        print(f"{kname:16} sargas {len(files):4}  ślokas {len(out) - n0:6}")
    with open(f"{OUT}/ramayana_docs.jsonl", "w") as f:
        for d in out:
            f.write(json.dumps(d, ensure_ascii=False) + "\n")
    json.dump([["vr", "Vālmīki Rāmāyaṇa", "Books"]], open(f"{OUT}/ramayana_collections.json", "w"), ensure_ascii=False)
    print("total", len(out))


if __name__ == "__main__":
    main()
