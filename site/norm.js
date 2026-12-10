// Text normalisation — MUST match build/norm.py (checked by build/test_norm.py).
const STOP = new Set(`a an and are as at be been but by for from had has have he her him his i if in into is it its
me my no not of on or our she so than that the their them then there these they this those to was we were
what when which who whom why will with you your all also any can do does did just more one only other such
very would should could us shall may might o thus therefore because like same etc yes`.split(/\s+/));

const COMB = /[̀-ͯ]/g;
const SPLIT = /[^a-z0-9]+/;

export function foldStr(s) {
  return s.normalize("NFKD").replace(COMB, "").toLowerCase();
}

export function fold(s, compounds = true) {
  s = foldStr(s);
  const out = [];
  for (const chunk of s.split(/\s+/)) {
    const parts = chunk.split(SPLIT).filter(Boolean);
    for (const p of parts) {
      if (!STOP.has(p) && (p.length > 1 || /^\d+$/.test(p))) out.push(p);
    }
    if (compounds && parts.length > 1 && parts.length <= 4 && chunk.includes("-")) {
      const j = parts.join("");
      if (/^[a-z]+$/.test(j)) out.push(j);
    }
  }
  return out;
}

const VOW = "aeiou";
const SUFS = [["ies", "y"], ["ing", ""], ["ness", ""], ["ful", ""], ["edly", ""],
  ["ed", ""], ["ly", ""], ["es", "e"], ["s", ""]];

const KEY_EXCEPT = { canto: "canto", cantos: "canto" };

export function key(t) {
  if (KEY_EXCEPT[t]) return KEY_EXCEPT[t];
  t = t.replace(/([aei])sh$/, "$1sa");
  t = t.replaceAll("chh", "c").replaceAll("ch", "c").replaceAll("sh", "s");
  t = t.replaceAll("aa", "a").replaceAll("ee", "i").replaceAll("oo", "u").replaceAll("w", "v");
  t = t.replace(/(?<=[^aeiou\W\d])ri(?=[^aeiou\W\d])/g, "r");
  t = t.replace(/(.)\1+/g, "$1");
  if (t.length > 4 && "hm".includes(t.at(-1)) && VOW.includes(t.at(-2))) t = t.slice(0, -1);
  const t2 = stripVowel(t);
  if (t2 !== t) return t2;
  for (const [suf, rep] of SUFS) {
    if (t.endsWith(suf) && t.length - suf.length >= 3) { t = t.slice(0, t.length - suf.length) + rep; break; }
  }
  return stripVowel(t);
}

const stripVowel = t => (t.length > 3 && (VOW + "y").includes(t.at(-1)) ? t.slice(0, -1) : t);

export function fnv(s) {
  let h = 0x811c9dc5;
  for (const b of new TextEncoder().encode(s)) {
    h ^= b;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

// Devanagari -> IAST, so a teacher can type क्रोध and find krodha.
const DV_V = { "अ": "a", "आ": "ā", "इ": "i", "ई": "ī", "उ": "u", "ऊ": "ū", "ऋ": "ṛ", "ॠ": "ṝ", "ए": "e", "ऐ": "ai", "ओ": "o", "औ": "au" };
const DV_M = { "ा": "ā", "ि": "i", "ी": "ī", "ु": "u", "ू": "ū", "ृ": "ṛ", "ॄ": "ṝ", "े": "e", "ै": "ai", "ो": "o", "ौ": "au" };
const DV_C = { "क": "k", "ख": "kh", "ग": "g", "घ": "gh", "ङ": "ṅ", "च": "c", "छ": "ch", "ज": "j", "झ": "jh", "ञ": "ñ",
  "ट": "ṭ", "ठ": "ṭh", "ड": "ḍ", "ढ": "ḍh", "ण": "ṇ", "त": "t", "थ": "th", "द": "d", "ध": "dh", "न": "n",
  "प": "p", "फ": "ph", "ब": "b", "भ": "bh", "म": "m", "य": "y", "र": "r", "ल": "l", "व": "v", "श": "ś",
  "ष": "ṣ", "स": "s", "ह": "h", "ळ": "ḷ", "क़": "q", "ख़": "kh", "ग़": "g", "ज़": "z", "ड़": "ṛ", "ढ़": "ṛh", "फ़": "f" };
const DV_O = { "ं": "ṁ", "ः": "ḥ", "ँ": "m̐", "ऽ": "'", "्": "", "।": " ", "॥": " " };

export function deva2iast(s) {
  if (!/[ऀ-ॿ]/.test(s)) return s;
  let out = "";
  const ch = [...s.normalize("NFC")];
  for (let i = 0; i < ch.length; i++) {
    const c = ch[i], nx = ch[i + 1];
    if (DV_C[c] !== undefined) {
      out += DV_C[c];
      if (nx === "्") { i++; continue; }
      if (nx && DV_M[nx] !== undefined) { out += DV_M[nx]; i++; continue; }
      // Hindi drops the final inherent 'a'; Sanskrit keeps it. Variant keys absorb the difference.
      out += "a";
    } else if (DV_V[c] !== undefined) out += DV_V[c];
    else if (DV_O[c] !== undefined) out += DV_O[c];
    else if (c >= "०" && c <= "९") out += String(c.charCodeAt(0) - 0x966);
    else out += c;
  }
  return out;
}

// Loose "sound skeleton" for śloka search — MUST match vnorm() in build/norm.py.
export function vnorm(s) {
  s = foldStr(s).replace(/[^a-z]/g, "");
  s = s.replaceAll("sh", "s").replaceAll("aa", "a").replaceAll("ee", "i").replaceAll("oo", "u").replaceAll("w", "v");
  s = s.replaceAll("h", "").replaceAll("m", "n");
  return s.replace(/(.)\1+/g, "$1");
}
