"""Split the 245-page Caitanya-maṅgala PDF into 50-page parts site/pdf/cm-<k>.pdf (k = 0..4) so a page can open in the
browser's own PDF viewer without downloading the whole file.
PDF page n (1-based)  ->  pdf/cm-{(n-1)//50}.pdf, page {(n-1)%50 + 1} inside it.
Usage: python3 build/cm_pdf_split.py [--force]"""
import os
import sys

import fitz

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.environ.get("CM_PDF", os.path.expanduser("~/Downloads/Caitanya Mangala.pdf"))
OUT = os.path.join(ROOT, "site", "pdf")
PART = 50


def split(force=False):
    os.makedirs(OUT, exist_ok=True)
    src = fitz.open(SRC)
    total = 0
    n = (src.page_count + PART - 1) // PART
    for k in range(n):
        path = f"{OUT}/cm-{k}.pdf"
        if os.path.exists(path) and not force:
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
    return n, total


if __name__ == "__main__":
    n, total = split("--force" in sys.argv)
    print(f"{n} parts, {total / 1e6:.1f} MB in {OUT}")
