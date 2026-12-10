"""Split Chaitanya Bhagvat.pdf into 50-page parts (site/pdf/cb-<k>.pdf), part k = PDF pages k*50+1 .. k*50+50, so a verse opens at its
exact page in the PDF viewer (pdf.html?file=cb-<k>.pdf&p=<page in part>) without downloading the 29 MB file.
Same idea as build/pdf_split.py.  Usage: python3 build/cb_pdf_split.py [path/to/Chaitanya\\ Bhagvat.pdf] [--force]"""
import os
import sys
import time

import fitz

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
args = [a for a in sys.argv[1:] if not a.startswith("--")]
SRC = args[0] if args else os.path.expanduser("~/Downloads/Chaitanya Bhagvat.pdf")
OUT = os.path.join(ROOT, "site", "pdf")
PART = 50

os.makedirs(OUT, exist_ok=True)
src = fitz.open(SRC)
t0, total = time.time(), 0
parts = (src.page_count + PART - 1) // PART
for k in range(parts):
    path = f"{OUT}/cb-{k}.pdf"
    if os.path.exists(path) and "--force" not in sys.argv:
        total += os.path.getsize(path)
        continue
    d = fitz.open()
    d.insert_pdf(src, from_page=k * PART, to_page=min((k + 1) * PART, src.page_count) - 1)
    try:
        d.subset_fonts()
    except Exception:
        pass
    d.save(path, garbage=4, deflate=True)
    total += os.path.getsize(path)
print(f"{parts} parts, {total / 1e6:.0f} MB, {time.time() - t0:.0f}s")
