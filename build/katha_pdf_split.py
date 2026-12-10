"""Split the Kathamrita Bindu collection PDF into 50-page parts: site/pdf/katha-<k>.pdf (part k, 0-based = PDF pages k*50+1 .. k*50+50), so a page opens
in the browser's PDF viewer without downloading the 80 MB file. Pages are copied with insert_pdf: the (already heavily compressed) image streams are
copied byte for byte - nothing is re-encoded, enlarged or enhanced. Usage: python build/katha_pdf_split.py [source.pdf] [--force]"""
import os, sys, time
import fitz

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = next((a for a in sys.argv[1:] if a.endswith(".pdf")), os.path.expanduser("~/research/articles-src/article_collection.pdf"))
OUT = os.path.join(ROOT, "site", "pdf")
PART = 50
os.makedirs(OUT, exist_ok=True)
src = fitz.open(SRC)
t0, total, n = time.time(), 0, (src.page_count + PART - 1) // PART
for k in range(n):
    path = f"{OUT}/katha-{k}.pdf"
    if os.path.exists(path) and "--force" not in sys.argv:
        total += os.path.getsize(path); continue
    d = fitz.open()
    d.insert_pdf(src, from_page=k * PART, to_page=min((k + 1) * PART, src.page_count) - 1)
    d.save(path, garbage=4, deflate=True, deflate_fonts=True)
    total += os.path.getsize(path)
print(f"{n} parts, {total / 1e6:.1f} MB (source {os.path.getsize(SRC) / 1e6:.1f} MB), {time.time() - t0:.0f}s")
