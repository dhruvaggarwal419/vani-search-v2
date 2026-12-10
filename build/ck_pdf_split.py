"""Split the Mahā-kāvya PDF into 50-page parts (site/pdf/ck-<k>.pdf) so a verse can open at its exact page in the browser's PDF viewer
without downloading the whole file. PDF page p (1-based) -> pdf/ck-{(p-1)//50}.pdf, page (p-1)%50+1   (same rule as ck_ingest.py).

  python build/ck_pdf_split.py [path-to-pdf] [--force]"""
import os
import sys
import time

import fitz

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = next((a for a in sys.argv[1:] if not a.startswith("--")), os.path.expanduser("~/Downloads/Sri_Krsna_Caitanya_Carita_Maha_Kavya_Indexed.pdf"))
OUT = os.path.join(ROOT, "site", "pdf")
PART = 50

os.makedirs(OUT, exist_ok=True)
src = fitz.open(SRC)
t0, total, made = time.time(), 0, 0
for k in range((src.page_count + PART - 1) // PART):
    path = f"{OUT}/ck-{k}.pdf"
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
    made += 1
print(f"{k + 1} parts ({made} written), {total / 1e6:.1f} MB, {time.time() - t0:.0f}s")
