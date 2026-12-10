"""Text normalisation shared by the index builder and the browser (site/norm.js).

Both files MUST stay in sync: test_norm.py checks that they give identical output.

fold(text)  -> list of index terms (diacritics removed, lowercase)
key(term)   -> loose "variant key"; terms with the same key are spelling /
               inflection variants of each other (krishna ~ krsna ~ krsnah,
               desire ~ desires ~ desired). Keys are NOT indexed; they are only
               used to find variants of a query word.
"""
import re
import unicodedata

STOP = set("""a an and are as at be been but by for from had has have he her him his i if in into is it its
me my no not of on or our she so than that the their them then there these they this those to was we were
what when which who whom why will with you your all also any can do does did just more one only other such
very would should could us shall may might o thus therefore because like same etc yes""".split())

_COMB = re.compile(r"[̀-ͯ]")
_SPLIT = re.compile(r"[^a-z0-9]+")


def fold_str(s):
    s = unicodedata.normalize("NFKD", s)
    s = _COMB.sub("", s).lower()
    return s


def fold(s, compounds=True):
    """Tokens for indexing/searching. Hyphenated compounds also give a joined token."""
    s = fold_str(s)
    out = []
    for chunk in re.split(r"\s+", s):
        parts = [p for p in _SPLIT.split(chunk) if p]
        for p in parts:
            if p not in STOP and (len(p) > 1 or p.isdigit()):
                out.append(p)
        if compounds and 1 < len(parts) <= 4 and "-" in chunk:
            j = "".join(parts)
            if j.isalpha():
                out.append(j)
    return out


_VOW = "aeiou"


KEY_EXCEPT = {"canto": "canto", "cantos": "canto"}


def key(t):
    if t in KEY_EXCEPT:
        return KEY_EXCEPT[t]
    t = re.sub(r"([aei])sh$", r"\1sa", t)  # Hindi-style endings: hrishikesh -> hrishikesa
    t = t.replace("chh", "c").replace("ch", "c").replace("sh", "s")
    t = t.replace("aa", "a").replace("ee", "i").replace("oo", "u").replace("w", "v")
    # "ri" written for vocalic r between consonants: krishna -> krsna, hrishikesh -> hrsikes
    t = re.sub(r"(?<=[^aeiou\W\d])ri(?=[^aeiou\W\d])", "r", t)
    t = re.sub(r"(.)\1+", r"\1", t)  # collapse doubles
    if len(t) > 4 and t[-1] in "hm" and t[-2] in _VOW:
        t = t[:-1]
    t2 = _strip_vowel(t)
    if t2 != t:  # ended in a vowel: Sanskrit-like, English suffix rules would damage it (kamsa)
        return t2
    for suf, rep in (("ies", "y"), ("ing", ""), ("ness", ""), ("ful", ""), ("edly", ""),
                     ("ed", ""), ("ly", ""), ("es", "e"), ("s", "")):
        if t.endswith(suf) and len(t) - len(suf) >= 3:
            t = t[: len(t) - len(suf)] + rep
            break
    return _strip_vowel(t)


def _strip_vowel(t):
    return t[:-1] if len(t) > 3 and t[-1] in _VOW + "y" else t


def fnv(s):
    h = 0x811C9DC5
    for b in s.encode("utf-8"):
        h ^= b
        h = (h * 0x01000193) & 0xFFFFFFFF
    return h


def vnorm(s):
    """Loose 'sound skeleton' of Sanskrit text for śloka search: no spaces, no diacritics,
    no 'h' (aspirates / visarga are often dropped when typing), m=n (anusvāra), doubles collapsed."""
    s = re.sub(r"[^a-z]", "", fold_str(s))
    s = s.replace("sh", "s").replace("aa", "a").replace("ee", "i").replace("oo", "u").replace("w", "v")
    s = s.replace("h", "").replace("m", "n")
    return re.sub(r"(.)\1+", r"\1", s)
