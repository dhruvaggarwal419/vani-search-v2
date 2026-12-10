"""Write one printable HTML per kāṇḍa (build/out/ramayana_html/) for the PDF step (build/ramayana_pdf.mjs).
Each śloka: reference, Devanagari, IAST, English translation. Cover page credits the translators."""
import html
import json
import os
from collections import OrderedDict

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "build", "out", "ramayana_html")
os.makedirs(OUT, exist_ok=True)
e = html.escape

CSS = """
@page { size: A4; margin: 18mm 16mm 18mm 16mm; }
body { font-family: "Noto Serif", Georgia, serif; color: #222; font-size: 11pt; line-height: 1.5; }
.cover { height: 250mm; display: flex; flex-direction: column; justify-content: center; text-align: center; page-break-after: always; }
.cover h1 { font-size: 34pt; margin: 0 0 6mm; color: #8a3a0e; }
.cover h2 { font-size: 20pt; margin: 0 0 14mm; font-weight: normal; }
.cover p { color: #555; font-size: 10.5pt; }
h3.sarga { font-size: 16pt; color: #8a3a0e; border-bottom: 1px solid #d9c3a9; padding-bottom: 2mm; margin: 0 0 4mm; page-break-before: always; }
.v { page-break-inside: avoid; margin: 0 0 5mm; }
.ref { font: 600 9pt Helvetica, Arial, sans-serif; color: #8a3a0e; letter-spacing: .03em; }
.dv { font-family: "Kohinoor Devanagari", "Devanagari Sangam MN", "Noto Serif Devanagari", serif; font-size: 13pt; color: #6a2c0c; white-space: pre-line; text-align: center; margin: 1mm 0; }
.tr { font-style: italic; color: #6a2c0c; white-space: pre-line; text-align: center; font-size: 10.5pt; }
.tl { margin-top: 1.5mm; }
"""


def main():
    docs = [json.loads(l) for l in open(os.path.join(ROOT, "build", "out", "ramayana_docs.jsonl"))]
    kandas = OrderedDict()
    for d in docs:
        k, s = d["h"].split(" · ")
        kandas.setdefault(k, OrderedDict()).setdefault(s, []).append(d)
    order = ["Bāla Kāṇḍa", "Ayodhyā Kāṇḍa", "Araṇya Kāṇḍa", "Kiṣkindhā Kāṇḍa", "Sundara Kāṇḍa", "Yuddha Kāṇḍa"]
    for k, sargas in kandas.items():
        n = order.index(k) + 1          # file number = kāṇḍa number
        parts = [f"<!doctype html><html><head><meta charset='utf-8'><title>Vālmīki Rāmāyaṇa — {e(k)}</title><style>{CSS}</style></head><body>",
                 f"<div class='cover'><h1>Vālmīki Rāmāyaṇa</h1><h2>{e(k)}</h2>"
                 f"<p>Sanskrit text with transliteration and English translation · {len(sargas)} sargas</p>"
                 f"<p>{e(docs[0]['cr'])}</p><p>Compiled for study on Vāṇī Search</p></div>"]
        for s, vs in sargas.items():
            parts.append(f"<h3 class='sarga'>{e(k)} — {e(s)}</h3>")
            for d in vs:
                parts.append(f"<div class='v'><div class='ref'>{e(d['r'])}</div><div class='dv'>{e(d.get('dv', ''))}</div>"
                             f"<div class='tr'>{e(d.get('tr', ''))}</div><div class='tl'>{e(d.get('tl', ''))}</div></div>")
        parts.append("</body></html>")
        with open(f"{OUT}/{n}.html", "w") as f:
            f.write("".join(parts))
        print(n, k, len(sargas), "sargas")


if __name__ == "__main__":
    main()
