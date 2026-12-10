// Scripture references in running text -> links to the verse in our own reader.
// ONE parser for the whole site (reader, search excerpts, lists...). It works on the text at render time; the stored text is never rewritten.
// To support another book later, add one entry to BOOKS (and the book key to the 'refs' keys that build/index.py writes).
//   findRefs(text)            -> [{start, end, book, lila, num, label}]   every reference found (a list "BG 4.24, 4.25" gives two entries)
//   resolveRef(ref, R, collOf) -> {id, key} | null                           the passage of that verse in the book itself (null: the verse is not in our data)
const L = "[iīIĪ]", A = "[aāAĀ]";
const DASH = "[-–—‒−]";
const LILA = `(?:[AĀ]di|Madhya|Antya)`;
// book name forms (case-insensitive, with or without diacritics)
const NAME_BG = `(?:B\\.?\\s?g\\.?|BG|Bhagavad[- ]?g${L}t${A})`;
const NAME_SB = `(?:S\\.?\\s?B\\.?|SB|Bh${A}g\\.?|Bh${A}gavatam|[SŚ]r${L}mad[- ]Bh${A}gavatam|[SŚ]r${L}mad[- ]Bh${A}gavata)`;
const NAME_CC = `(?:C\\.?\\s?c\\.?|CC|(?:[SŚ]r${L}\\s+)?Caitanya[- ]carit${A}m[rṛ]ta)`;
const SEP = `(?:\\s*(?:[,;]|\\band\\b)\\s*)`;
const NUM2 = `\\d{1,2}\\.\\d{1,3}(?:\\s*${DASH}\\s*\\d{1,3})?`;       // 2.56  /  2.56-57
const NUM3 = `\\d{1,2}\\.\\d{1,3}\\.\\d{1,3}(?:\\s*${DASH}\\s*\\d{1,3})?`;   // 10.20.33  /  10.20.33-34
const BOOKS = [
  { book: "bg", head: new RegExp(`(?<![\\p{L}\\d])${NAME_BG}\\s*\\.?\\s*(${NUM2})`, "giu"), next: new RegExp(`^${SEP}(${NUM2})(?!\\.\\d)`, "iu") },
  { book: "sb", head: new RegExp(`(?<![\\p{L}\\d])${NAME_SB}\\s*\\.?\\s*(${NUM3})`, "giu"), next: new RegExp(`^${SEP}(${NUM3})`, "iu") },
  // CC: "CC Madhya 24.257", "Cc. Ādi 1.1", "Śrī Caitanya-caritāmṛta Antya 20.21", "Madhya-līlā 24.257"
  { book: "cc", head: new RegExp(`(?<![\\p{L}\\d])(?:${NAME_CC}\\s*\\.?\\s*)?(${LILA})(?:[- ]?l${L}l${A})?\\s*\\.?\\s*(${NUM2})`, "giu"), next: new RegExp(`^${SEP}(${NUM2})(?!\\.\\d)`, "iu"), lila: true },
];
const foldLila = s => s.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().slice(0, 3);   // adi / mad / ant

export function findRefs(text) {
  const out = [];
  for (const B of BOOKS) {
    B.head.lastIndex = 0;
    let m;
    while ((m = B.head.exec(text))) {
      let lila = "", numRaw, numStart;
      if (B.lila) { lila = foldLila(m[1]); numRaw = m[2]; } else numRaw = m[1];
      numStart = m.index + m[0].length - numRaw.length;
      // a bare "Madhya 24.257" (no book name) is only a reference when written as "Madhya-līlā 24.257" or after "CC"; plain "Antya 2.3" in other contexts is left alone
      if (B.lila && !/^(?:\S*\s*)?(?:CC|C\.?\s?c\.?|Caitanya|[SŚ]r[iī])/i.test(m[0]) && !/l[iī]l[aā]/i.test(m[0])) continue;
      out.push({ start: m.index, end: m.index + m[0].length, book: B.book, lila, num: numRaw.replace(/\s+/g, ""), label: m[0] });   // the whole reference is the link text: "BG 2.56–57"
      // a list: "BG 4.24, 4.25" -> the following numbers are references of the same book
      let pos = m.index + m[0].length;
      for (;;) {
        const nm = B.next.exec(text.slice(pos));
        if (!nm) break;
        const raw = nm[1], s0 = pos + nm[0].length - raw.length;
        out.push({ start: s0, end: pos + nm[0].length, book: B.book, lila, num: raw.replace(/\s+/g, ""), label: text.slice(s0, pos + nm[0].length) });
        pos += nm[0].length;
      }
      B.head.lastIndex = Math.max(B.head.lastIndex, pos);
    }
  }
  out.sort((a, b) => a.start - b.start);
  const clean = [];                                    // overlaps (the same text matched by two books) are dropped
  for (const r of out) if (!clean.length || r.start >= clean[clean.length - 1].end) clean.push(r);
  return clean;
}

const LILA_KEY = { adi: "adi", mad: "madhya", ant: "antya" };
// key used by refs.json: bg2.13 · sb1.2.6 · ccadhya1.1 (lila name folded) ...  ranges are stored as bg1.16-18
export function refKey(r) {
  const n = r.num.replace(/[–—‒−]/g, "-");
  return r.book + (r.lila ? LILA_KEY[r.lila] : "") + n;
}
export function resolveRef(r, R, collOf) {
  if (!R || !R.refs) return null;
  const n = r.num.replace(/[–—‒−]/g, "-");
  const first = n.split("-")[0];                       // a range links to its first verse
  const pre = r.book + (r.lila ? LILA_KEY[r.lila] : "");
  const own = ids => (ids || []).find(id => collOf(id)?.key === r.book) ?? null;     // the passage in the book itself, not in a commentary
  let key = pre + first, id = own(R.refs[key]);
  if (id == null) {                                    // the verse is inside a grouped passage (bg1.16-18)
    const parts = first.split("."), last = +parts.pop(), base = pre + parts.join(".") + ".";
    for (const [rk, ids] of Object.entries(R.refs)) {
      if (!rk.startsWith(base)) continue;
      const mm = rk.slice(base.length).match(/^(\d+)-(\d+)$/);
      if (mm && last >= +mm[1] && last <= +mm[2] && own(ids) != null) { id = own(ids); key = rk; break; }
    }
  }
  return id == null ? null : { id, key };
}
// the reference of the page being read ("SB 1.2.6", "BG 1.16-18") as refs.json keys it, to avoid a link from a verse to itself
export function selfKeys(r) {
  if (!r) return new Set();
  const s = String(r).normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[–—]/g, "-");
  let m;
  if ((m = s.match(/^bg\.? ?([\d.]+(?:-\d+)?)/))) return new Set(["bg" + m[1]]);
  if ((m = s.match(/^sb ?([\d.]+(?:-\d+)?)/))) return new Set(["sb" + m[1]]);
  if ((m = s.match(/^cc (adi|madhya|antya) ([\d.]+(?:-\d+)?)/))) return new Set(["cc" + m[1] + m[2]]);
  return new Set();
}
