"""Check that norm.py and site/norm.js agree, and that key() groups the variants we expect."""
import json
import os
import subprocess
import sys

sys.path.insert(0, os.path.dirname(__file__))
from norm import fold, key, fnv, vnorm  # noqa: E402

SAMPLES = ["canto", "chanting", "kamsa", "Ganesh", "Gaṇeśa", "Kṛṣṇa", "krishna", "KRSNA", "kṛṣṇaḥ", "Kṛṣṇam", "dharma-kṣetre", "Hṛṣīkeśa", "hrishikesh",
           "lust", "lusty", "lustful", "desires", "desired", "desiring", "kāmaḥ", "kama", "Caitanya",
           "Chaitanya", "Śrīmad-Bhāgavatam", "bhagavatam", "ātmā", "atma", "the soul is eternal",
           "Bhagavad-gītā 3.37", "saṅkīrtana", "sankirtan", "Vṛndāvana", "vrindavan", "Īśopaniṣad"]

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
js = f"""
import {{fold, key, fnv, vnorm, deva2iast}} from '{ROOT}/site/norm.js';
const S = {json.dumps(SAMPLES)};
const V = {json.dumps(['कर्मण्येवाधिकारस्ते', 'यदा यदा हि धर्मस्य', 'सर्वधर्मान्परित्यज्य मामेकं शरणं व्रज'])};
console.log(JSON.stringify(S.map(s => [fold(s), fold(s).map(key), fnv(s), vnorm(s)])));
console.log(JSON.stringify(V.map(v => vnorm(deva2iast(v)))));
"""
out = subprocess.run(["node", "--input-type=module", "-e", js], capture_output=True, text=True, check=True).stdout
lines = out.strip().split("\n")
js_res, js_dev = json.loads(lines[0]), json.loads(lines[1])
py_res = [[fold(s), [key(t) for t in fold(s)], fnv(s), vnorm(s)] for s in SAMPLES]
bad = 0
for s, a, b in zip(SAMPLES, py_res, js_res):
    flag = "" if a == b else "   <-- MISMATCH"
    bad += bool(flag)
    print(f"{s:28} {a[0]} {a[1]}{flag}")
for x, y in [("krishna", "kṛṣṇa"), ("kṛṣṇaḥ", "krsna"), ("hrishikesh", "Hṛṣīkeśa"), ("desires", "desiring"),
             ("lusty", "lust"), ("kāmaḥ", "kama"), ("chaitanya", "caitanya"), ("sankirtan", "saṅkīrtana"),
             ("vrindavan", "Vṛndāvana"), ("ganesh", "gaṇeśa"), ("sannyasi", "sannyāsa")]:
    kx, ky = key(fold(x)[0]), key(fold(y)[0])
    print(f"{'OK ' if kx == ky else 'NO '} {x} ~ {y}: {kx} / {ky}")
verses = {"karmany evadhikaras te": "karmaṇy evādhikāras te mā phaleṣu kadācana",
          "yada yada hi dharmasya": "yadā yadā hi dharmasya glānir bhavati bhārata",
          "sarva dharman parityajya mam ekam sharanam vraja": "sarva-dharmān parityajya mām ekaṁ śaraṇaṁ vraja"}
for (typed, verse), dev in zip(verses.items(), js_dev):
    ok = vnorm(typed) in vnorm(verse) and dev in vnorm(verse)
    bad += not ok
    print(f"{'OK ' if ok else 'NO '} sloka: {typed!r} / devanagari -> {dev}  in  {vnorm(verse)}")
sys.exit(1 if bad else 0)
