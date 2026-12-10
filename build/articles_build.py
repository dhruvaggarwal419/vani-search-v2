"""Article collections (Kathāmṛta Bindu, Pune Stories): small data files for the site, written after build/index.py (build.sh does).
  site/data/katha-structure.json   issues -> articles (titles verbatim from the PDF's own index) with PDF pages
  site/data/pune-structure.json    stories (index number, title, page)
  site/data/article-titles.json    every title with the passage id it opens (for the title-first block at the top of search results)
Passage id of PDF page p of a collection = collection start + p - 1 (one passage per PDF page, none skipped)."""
import json, os, sys
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "build", "out"); DATA = os.path.join(ROOT, "site", "data")
M = json.load(open(os.path.join(DATA, "manifest.json"), encoding="utf-8"))
start = {c["key"]: c["start"] for c in M["collections"]}
titles = {}
if "katha" in start and os.path.exists(f"{OUT}/katha_structure.json"):
    S = json.load(open(f"{OUT}/katha_structure.json", encoding="utf-8"))
    slim = {"pages_total": S["pages_total"], "first_content_page": S["first_content_page"], "issues": [
        {"no": i["no"], "date": i.get("date", ""), "start": i["start"], "end": i["end"], "articles": [[a["title"], a["page"], 1 if a.get("extra") else 0] for a in i["articles"]]} for i in S["issues"]]}
    json.dump(slim, open(f"{DATA}/katha-structure.json", "w", encoding="utf-8"), ensure_ascii=False, separators=(",", ":"))
    titles["katha"] = {"start": start["katha"], "items": [[i["no"], a["title"], a["page"]] for i in S["issues"] for a in i["articles"]]}
if "pune" in start and os.path.exists(f"{OUT}/pune_structure.json"):
    S = json.load(open(f"{OUT}/pune_structure.json", encoding="utf-8"))
    slim = {"pages_total": S["pages_total"], "stories": [[s["no"], s["title"], s["page"]] for s in S["stories"]]}
    json.dump(slim, open(f"{DATA}/pune-structure.json", "w", encoding="utf-8"), ensure_ascii=False, separators=(",", ":"))
    titles["pune"] = {"start": start["pune"], "items": [[s["no"], s["title"], s["page"]] for s in S["stories"]]}
json.dump(titles, open(f"{DATA}/article-titles.json", "w", encoding="utf-8"), ensure_ascii=False, separators=(",", ":"))
print({k: len(v["items"]) for k, v in titles.items()}, "titles")
