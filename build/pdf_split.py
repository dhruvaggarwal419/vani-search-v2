"""Split the Acharyas Folio PDF into 50-page parts (site/pdf/acharya-<k>.pdf) so a passage can open
at its exact page in the browser's own PDF viewer, without downloading the 181 MB file.
Passage with 0-based pdf page pp  ->  pdf/acharya-{pp // 50}.pdf#page={pp % 50 + 1}"""
import os
import sys
import time

import fitz

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, "raw", "f2", "Acharyas Folio.pdf")
OUT = os.path.join(ROOT, "site", "pdf")
PART = 50

os.makedirs(OUT, exist_ok=True)
src = fitz.open(SRC)
t0, total = time.time(), 0
for k in range((src.page_count + PART - 1) // PART):
    path = f"{OUT}/acharya-{k}.pdf"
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
print(f"{k + 1} parts, {total / 1e6:.0f} MB, {time.time() - t0:.0f}s")
