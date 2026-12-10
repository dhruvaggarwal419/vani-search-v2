"""Find the page of every Rāmāyaṇa verse in site/pdf/ramayana-<n>.pdf -> build/out/ramayana_pdfmap.json"""
import json
import os
import re

import fitz

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
m = {}
for n in range(1, 7):
    f = f"{ROOT}/site/pdf/ramayana-{n}.pdf"
    if not os.path.exists(f):
        continue
    d = fitz.open(f)
    for i in range(d.page_count):
        for ref in re.findall(r"^(Rāmāyaṇa \d+\.\d+\.[\d\-]+)\s*$", d[i].get_text(), flags=re.M):
            m.setdefault(ref, [f"ramayana-{n}.pdf", i + 1])
json.dump(m, open(f"{ROOT}/build/out/ramayana_pdfmap.json", "w"), ensure_ascii=False)
print(len(m), "verses mapped")
