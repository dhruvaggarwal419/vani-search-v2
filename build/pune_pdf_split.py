"""Pune Stories PDF -> 50-page parts site/pdf/pune-<k>.pdf (part k, 0-based = PDF pages k*50+1 .. k*50+50), so a passage opens at its page in
the browser's PDF viewer without downloading the whole file. Pages are copied with insert_pdf only: images and text are NOT re-encoded or
changed (deflate only packs streams that were not compressed yet).
  python3 build/pune_pdf_split.py [path/to/pune_stories.pdf]"""
import os, sys, time
import fitz

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = sys.argv[1] if len(sys.argv) > 1 else os.path.expanduser("~/research/articles-src/pune_stories.pdf")
OUT = os.path.join(ROOT, "site", "pdf")
PART = 50
os.makedirs(OUT, exist_ok=True)
src = fitz.open(SRC)
t0, total = time.time(), 0
parts = (src.page_count + PART - 1) // PART
for k in range(parts):
    d = fitz.open()
    d.insert_pdf(src, from_page=k * PART, to_page=min((k + 1) * PART, src.page_count) - 1)
    path = f"{OUT}/pune-{k}.pdf"
    d.save(path, garbage=3, deflate=True)
    total += os.path.getsize(path)
print(f"{parts} parts, {total / 1e6:.1f} MB (source {os.path.getsize(SRC) / 1e6:.1f} MB), {time.time() - t0:.0f}s")
