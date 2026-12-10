"""Download Vālmīki Rāmāyaṇa sarga pages from valmikiramayan.net (politely, one at a time) into
raw/ramayana/<kanda>/<n>.html. Re-running only fetches what is missing."""
import os
import re
import sys
import time
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "raw", "ramayana")
BASE = "https://www.valmikiramayan.net/"
UA = "Mozilla/5.0 (VaniSearch study index; contact via vani-search.gita-search.workers.dev)"
# dir, file prefix used in sarga pages, number of sargas
KANDAS = [("baala", "bala", 77), ("ayodhya", "ayodhya", 119), ("aranya", "aranya", 75),
          ("kish", None, 67), ("sundara", "sundara", 68), ("yuddha", "yuddha", 128)]


def get(url):
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    for i in range(4):
        try:
            with urllib.request.urlopen(req, timeout=40) as r:
                return r.read()
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return None
            time.sleep(3 * (i + 1))
        except Exception:
            time.sleep(3 * (i + 1))
    return None


def main():
    done = 0
    for kdir, prefix, n in KANDAS:
        os.makedirs(f"{OUT}/{kdir}", exist_ok=True)
        for s in range(1, n + 1):
            path = f"{OUT}/{kdir}/{s}.html"
            if os.path.exists(path) and os.path.getsize(path) > 2000:
                continue
            # the sarga frame page names the content page
            frame = None
            names = [f"{prefix}_{s}_frame.htm", f"{prefix}_5F{s}_frame.htm"] if prefix else []
            for name in names + [f"{kdir}_{s}_frame.htm", f"kishkindha_{s}_frame.htm", f"kishkindha_5F{s}_frame.htm", f"{kdir}_5F{s}_frame.htm"]:
                frame = get(f"{BASE}{kdir}/sarga{s}/{name}")
                if frame:
                    break
            src = re.search(rb'src="([^"]*sans[^"]*\.htm)"', frame or b"")
            if not src:
                print("no frame", kdir, s, flush=True)
                continue
            html = get(f"{BASE}{kdir}/sarga{s}/{src.group(1).decode()}")
            if not html:
                print("no page", kdir, s, flush=True)
                continue
            with open(path, "wb") as f:
                f.write(html)
            with open(path + ".url", "w") as f:
                f.write(f"{BASE}{kdir}/sarga{s}/{src.group(1).decode()}")
            done += 1
            if done % 25 == 0:
                print(f"{kdir} {s}/{n}  ({done} fetched)", flush=True)
            time.sleep(0.4)
    print("finished", done, "new pages", flush=True)


if __name__ == "__main__":
    main()
