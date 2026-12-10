"""Give code files a content-hash version (?v=...) so browsers and Cloudflare's edge never mix
an old app.js with new data. Run after editing site code (build.sh and deploy.sh do it)."""
import hashlib
import os
import re

SITE = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "site")
rd = lambda f: open(os.path.join(SITE, f), encoding="utf-8").read()
wr = lambda f, s: open(os.path.join(SITE, f), "w", encoding="utf-8").write(s)
h = lambda *fs: hashlib.sha1("".join(rd(f) for f in fs).encode()).hexdigest()[:8]

# helper modules imported by app.js (and by each other): all stamped with one hash of their combined content
LIBS = [f[:-3] for f in ("norm.js", "config.js", "bookindex.js", "adminbooks.js", "qparse.js", "search2.js", "synonyms.js", "navcmd.js", "refs.js") if os.path.exists(os.path.join(SITE, f))]
v_lib = h(*[l + ".js" for l in LIBS])
pat = re.compile(r'from "\./(' + "|".join(LIBS) + r')\.js(\?v=\w+)?"')
sub = lambda m: f'from "./{m.group(1)}.js?v={v_lib}"'
for f in ["app.js"] + [l + ".js" for l in LIBS]:
    s = rd(f); t = pat.sub(sub, s)
    if t != s: wr(f, t)
v_lib = h(*[l + ".js" for l in LIBS])   # the stamps themselves changed the files: hash again, stamp again until stable
for f in ["app.js"] + [l + ".js" for l in LIBS]:
    s = rd(f); t = pat.sub(lambda m: f'from "./{m.group(1)}.js?v={v_lib}"', s)
    if t != s: wr(f, t)
v_app, v_css = h("app.js"), h("style.css")
html = rd("index.html")
html = re.sub(r'src="app\.js(\?v=\w+)?"', f'src="app.js?v={v_app}"', html)
html = re.sub(r'href="style\.css(\?v=\w+)?"', f'href="style.css?v={v_css}"', html)
wr("index.html", html)
wr("pdf.html", re.sub(r'from "\./norm\.js(\?v=\w+)?"', f'from "./norm.js?v={h("norm.js", "config.js")}"', rd("pdf.html")))
wr("sw.js", re.sub(r'const SHELL = "shell-[\w-]+";', f'const SHELL = "shell-{v_app}{v_css}";', rd("sw.js")))
print("stamped app", v_app, "css", v_css, "lib", v_lib)
