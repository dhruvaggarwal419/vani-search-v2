// Book indexing helpers shared by the browser (upload / OCR) and the worker (reindex of books already added).
// Pure functions, no DOM. Pages are plain strings (one per PDF page, in PDF order).
//
//   stripRepeats(pages)            -> { pages, removed }   running headers / footers removed
//   pageLabels(pages)              -> { labels, offset }   printed page numbers (arabic / roman) vs PDF page numbers
//   parseContents(pages, labels)   -> entries from a printed "Contents" page
//   detectHeadings(pages, big)     -> chapter-like headings found in the text
//   buildToc({...})                -> one clean contents list, each entry with a confidence and a review flag
//   detectTags(pages, toc)         -> tag / keyword lines at the end of each article
//   parseTagLine(line, labelled)   -> list of tags, or null when the line is ordinary closing text

const ROMAN_RE = /^(?=[ivxlcdm]+$)m{0,3}(cm|cd|d?c{0,3})(xc|xl|l?x{0,3})(ix|iv|v?i{0,3})$/i;
const NUMLINE = /^[\s\-–—•·\[\(<]*([0-9]{1,4}|[ivxlc]{1,7})[\s\-–—•·\]\)>]*$/i;
const isRoman = s => ROMAN_RE.test(s);
const romanVal = s => { const m = { i: 1, v: 5, x: 10, l: 50, c: 100, d: 500, m: 1000 }; let t = 0; s = s.toLowerCase(); for (let i = 0; i < s.length; i++) { const v = m[s[i]], n = m[s[i + 1]] || 0; t += v < n ? -v : v; } return t; };
const toRoman = n => { const t = [[10, "x"], [9, "ix"], [5, "v"], [4, "iv"], [1, "i"]]; let r = ""; for (const [v, s] of t) while (n >= v) { r += s; n -= v; } return r; };

// light fold for comparing titles with page text: lower case, no accents, letters and digits only (Devanagari kept)
export const fold = s => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^\p{L}\p{N}ऀ-ॿ]+/gu, " ").trim();
const lines = t => String(t || "").split("\n").map(s => s.trim()).filter(Boolean);
const normRepeat = l => fold(l.replace(/[0-9]+/g, "#")).replace(/\d+/g, "#");

// ---------------------------------------------------------------- running headers / footers
export function stripRepeats(pages) {
  const N = pages.length;
  if (N < 6) return { pages: pages.slice(), removed: [] };
  const L = pages.map(lines), seen = new Map();
  L.forEach((ls, i) => {
    const pos = new Set();
    [0, 1, ls.length - 2, ls.length - 1].forEach(k => { if (k >= 0 && k < ls.length) pos.add(k); });
    const norm = new Set();
    for (const k of pos) { const n = normRepeat(ls[k]); if (n && n.length > 1 && !NUMLINE.test(ls[k])) norm.add(n); }
    for (const n of norm) seen.set(n, (seen.get(n) || 0) + 1);
  });
  // a line is a running header/footer when it repeats on a quarter of the pages (left/right pages often carry different heads)
  const bad = new Set([...seen].filter(([, c]) => c >= Math.max(3, N * 0.25)).map(([n]) => n));
  const removed = new Set();
  const out = L.map(ls => {
    const drop = new Set();
    [0, 1, ls.length - 2, ls.length - 1].forEach(k => { if (k >= 0 && k < ls.length && bad.has(normRepeat(ls[k])) && !NUMLINE.test(ls[k])) { drop.add(k); removed.add(normRepeat(ls[k])); } });
    return ls.filter((_, k) => !drop.has(k)).join("\n");
  });
  return { pages: out, removed: [...removed] };
}

// ---------------------------------------------------------------- printed page numbers
// Looks at the first / last two lines of each page for a bare number. Needs a consistent offset (printed − PDF index)
// on several pages before it trusts anything; roman numbers in the front matter are kept as they are.
export function pageLabels(pages, given) {
  const N = pages.length;
  if (given && given.length === N && given.some(Boolean)) return { labels: given.map(x => x || ""), offset: null, source: "pdf" };
  const found = pages.map(t => {
    const ls = lines(t), cand = [ls[ls.length - 1], ls[ls.length - 2], ls[0], ls[1]].filter(Boolean);
    for (const c of cand) { const m = c.match(NUMLINE); if (m) return m[1].toLowerCase(); }
    return null;
  });
  const votes = new Map();
  found.forEach((f, i) => { if (f && /^\d+$/.test(f)) { const o = +f - (i + 1); votes.set(o, (votes.get(o) || 0) + 1); } });
  let offset = null, best = 0;
  for (const [o, c] of votes) if (c > best) { best = c; offset = o; }
  if (best < Math.min(3, Math.ceil(N / 3))) offset = null;
  const labels = new Array(N).fill("");
  // roman front matter: a run of consecutive roman numerals at the start
  let romanOff = null; const rv = new Map();
  found.forEach((f, i) => { if (f && isRoman(f) && !/^\d+$/.test(f) && f.length <= 6 && i < Math.max(30, N * 0.15)) { const o = romanVal(f) - (i + 1); rv.set(o, (rv.get(o) || 0) + 1); } });
  let rb = 0; for (const [o, c] of rv) if (c > rb) { rb = c; romanOff = o; }
  if (rb < 2) romanOff = null;
  for (let i = 0; i < N; i++) {
    const f = found[i];
    if (offset != null && i + 1 + offset >= 1) labels[i] = String(i + 1 + offset);
    else if (f && /^\d+$/.test(f)) labels[i] = f;
    if (romanOff != null && (offset == null || i + 1 + offset < 1 || (f && isRoman(f) && !/^\d+$/.test(f)))) {
      const v = i + 1 + romanOff; if (v >= 1 && v < 4000 && (f ? isRoman(f) : true) && (offset == null || i + 1 + offset < 1)) labels[i] = toRoman(v);
    }
  }
  return { labels, offset, source: "text" };
}

// ---------------------------------------------------------------- printed contents page
const CONTENTS_HEAD = /^(table of contents|contents|content|index|विषय[- ]?सूची|अनुक्रमणिका|सूची|विषयानुक्रम|अनुक्रम)\s*$/i;
const ENTRY_LEADER = /^(.{2,140}?)[\s.·…_\-–—]{2,}\s*(\d{1,4}|[ivxlc]{1,7})\s*$/i;
const ENTRY_PLAIN = /^(.{3,100}?)\s+(\d{1,4})\s*$/;
function entryOf(line) { let m = line.match(ENTRY_LEADER); if (m) return [m[1].replace(/[\s.·…_]+$/, "").trim(), m[2].toLowerCase(), true]; m = line.match(ENTRY_PLAIN); return m ? [m[1].trim(), m[2], false] : null; }
function levelOf(t) {
  if (/^(part|section|book|canto|volume|खण्ड|भाग|स्कन्ध)\b/i.test(t)) return 0;
  const m = t.match(/^(\d+(?:\.\d+)+)\b/); if (m) return Math.min(3, m[1].split(".").length);
  return 1;
}
export function parseContents(pages, labels) {
  const N = pages.length, lim = Math.min(N, Math.max(12, Math.ceil(N * 0.15) + 8));
  const out = []; let inside = false, lastScore = 0;
  for (let i = 0; i < lim; i++) {
    const ls = lines(pages[i]);
    const head = ls.slice(0, 6).some(l => CONTENTS_HEAD.test(l.replace(/[:：]$/, "")));
    const ent = ls.map(entryOf).filter(Boolean);
    const leaders = ent.filter(e => e[2]).length;
    const looks = ent.length >= 5 && (leaders >= 4 || head) || (head && ent.length >= 3);
    if (looks) {
      inside = true; lastScore = ent.length;
      let pending = "";
      for (const l of ls) {
        if (CONTENTS_HEAD.test(l.replace(/[:：]$/, ""))) continue;
        const e = entryOf(l);
        if (e && (e[2] || head || leaders >= 4 || ent.length >= 8)) {
          const title = ((pending ? pending + " " : "") + e[0]).replace(/\s+/g, " ").trim();
          pending = ""; if (fold(title).length >= 2) out.push({ title, label: e[1], lvl: levelOf(title), page: i });
        } else if (!NUMLINE.test(l) && l.length < 90 && !/[.!?]$/.test(l)) pending = (pending ? pending + " " : "") + l; else pending = "";
      }
    } else if (inside) { if (ent.length >= 2 && i === lim - 1) continue; break; }
  }
  if (out.length < 3) return [];
  // map printed page -> PDF index
  const byLabel = new Map(); (labels || []).forEach((l, i) => { if (l && !byLabel.has(l)) byLabel.set(l, i); });
  const romanFirst = (labels || []).findIndex(l => l === "1");
  return out.map(e => {
    let idx = byLabel.has(e.label) ? byLabel.get(e.label) : null;
    if (idx == null && /^\d+$/.test(e.label) && romanFirst >= 0) idx = romanFirst + (+e.label - 1);
    return { title: e.title, lvl: e.lvl, label: e.label, pdfpage: idx == null ? null : idx + 1, contentsPage: e.page + 1 };
  }).filter(e => e.pdfpage != null && e.pdfpage <= N);
}

// ---------------------------------------------------------------- headings found in the text
const H_STRONG = /^(chapter|canto|part|section|book|lesson|adhy[aā]ya|skandha|k[aā][nṇ][dḍ]a|sarga|appendix|introduction|preface|foreword|prologue|epilogue|acknowledg[e]?ments?|conclusion|glossary|bibliography)\b[^.!?]{0,90}$/i;
const H_DEVA = /^(अध्याय|स्कन्ध|खण्ड|सर्ग|प्रकरण|भाग|प्रस्तावना|भूमिका|परिशिष्ट)\b.{0,60}$/;
const isCaps = l => { const letters = l.match(/\p{L}/gu) || []; const up = l.match(/\p{Lu}/gu) || []; return letters.length >= 4 && up.length / letters.length > 0.85 && l.split(/\s+/).length <= 9 && l.length <= 70 && !/[.,;:]$/.test(l); };
export function detectHeadings(pages, big) {
  const out = [];
  pages.forEach((t, i) => {
    const ls = lines(t).slice(0, 5), bg = new Set((big && big[i]) || []);
    for (const l of ls) {
      if (NUMLINE.test(l) || l.length < 3) continue;
      const strong = H_STRONG.test(l) || H_DEVA.test(l), b = bg.has(l), caps = isCaps(l);
      if (strong || (b && l.length <= 90 && !/[.!?]$/.test(l)) || (caps && ls.indexOf(l) < 3)) {
        out.push({ title: l.replace(/\s+/g, " "), lvl: levelOf(l), pdfpage: i + 1, src: "heading", conf: strong && b ? 0.9 : strong ? 0.8 : b ? 0.7 : 0.5 });
        break;
      }
    }
  });
  // the same title repeated on consecutive pages is a running head, not a chapter
  const keep = []; let prev = "";
  for (const h of out) { const f = fold(h.title); if (f !== prev) keep.push(h); prev = f; }
  const cnt = new Map(); keep.forEach(h => cnt.set(fold(h.title), (cnt.get(fold(h.title)) || 0) + 1));
  return keep.filter(h => cnt.get(fold(h.title)) <= 2 || H_STRONG.test(h.title));
}

// ---------------------------------------------------------------- one contents list
// outline: [{title, lvl, pdfpage}] from the PDF bookmarks (already resolved to page numbers)
export function buildToc({ outline, pages, labels, big }) {
  const N = pages.length, fp = pages.map(fold);
  const present = (title, pdfpage) => {
    const w = fold(title).split(" ").filter(x => x.length > 2).slice(0, 4);
    if (!w.length) return true;
    const hay = (fp[pdfpage - 1] || "") + " " + (fp[pdfpage] || "");
    return w.filter(x => hay.includes(x)).length >= Math.ceil(w.length / 2);
  };
  let toc = [], source = "";
  if (outline && outline.filter(o => o.pdfpage).length >= 3) {
    toc = outline.filter(o => o.pdfpage && o.pdfpage <= N).map(o => ({ title: o.title, lvl: o.lvl || 0, pdfpage: o.pdfpage, src: "bookmark", conf: 0.95 }));
    source = "bookmarks";
  } else {
    const c = parseContents(pages, labels);
    if (c.length >= 3) {
      toc = c.map(e => ({ title: e.title, lvl: e.lvl, pdfpage: e.pdfpage, src: "contents", conf: present(e.title, e.pdfpage) ? 0.9 : 0.45 }));
      source = "printed contents page";
    } else {
      toc = detectHeadings(pages, big); source = toc.length ? "detected headings" : "";
    }
  }
  toc.sort((a, b) => a.pdfpage - b.pdfpage);
  const idxLabel = p => (labels && labels[p - 1]) || "";
  return {
    source,
    toc: toc.map((e, k) => ({ ord: k, lvl: e.lvl, title: e.title.slice(0, 200), pdfpage: e.pdfpage, label: idxLabel(e.pdfpage), src: e.src, conf: e.conf, flag: e.conf < 0.6 ? 1 : 0 })),
  };
}

// the chapter / article title in force on each PDF page
export function headingPerPage(toc, N) {
  const h = new Array(N).fill(""); let k = 0, cur = "";
  const t = [...toc].sort((a, b) => a.pdfpage - b.pdfpage || a.lvl - b.lvl);
  for (let p = 1; p <= N; p++) { while (k < t.length && t[k].pdfpage <= p) { cur = t[k].title; k++; } h[p - 1] = cur; }
  return h;
}

// ---------------------------------------------------------------- tags at the end of an article
const TAG_LABEL = /^\s*(tags?|keywords?|key\s*words?|topics?|labels?|categories|category|filed\s+under|subjects?|themes?|index\s+terms|टैग|कीवर्ड|विषय|शब्द)\s*[:：\-–—]\s*(.*)$/i;
const STOP = new Set("the a an and or but for nor so yet to of in on at by with from as is are was were be been this that these those it its you your we our they their he she his her i me my not no if then than thank thanks please regards sincerely yours dear".split(" "));
export function parseTagLine(line, labelled) {
  let body = line.trim();
  const m = body.match(TAG_LABEL);
  let isLab = !!labelled;
  if (m) { isLab = true; body = m[2]; }
  const hash = (body.match(/#[\p{L}\p{N}_]+/gu) || []);
  let items;
  let viaHash = false;
  if (hash.length >= 2 && hash.join("").length > body.replace(/\s/g, "").length * 0.6) { items = hash.map(h => h.slice(1).replace(/_/g, " ")); viaHash = true; }
  else items = body.split(/\s*[,;|•·●▪◦•]\s*|\s{3,}|\s[-–—]\s/).map(x => x.replace(/^[#\s"'“”‘’(\[]+|[\s"'“”‘’)\].]+$/g, "")).filter(Boolean);
  items = [...new Set(items.map(x => x.replace(/\s+/g, " ")))];
  if (!items.length) return null;
  if (items.some(x => x.length > 45 || x.split(" ").length > 5)) return null;
  if (isLab || viaHash) return items.slice(0, 25);     // a label or #hashtags say clearly that these are tags
  // unlabelled: strict, so a normal closing sentence ("Thank you, Prabhu, for reading") is never taken for tags
  if (items.length < 4 || items.length > 20) return null;
  if (/[.!?]$/.test(body.trim())) return null;
  const sw = items.filter(x => x.toLowerCase().split(" ").some(w => STOP.has(w))).length;
  if (sw > 0) return null;
  if (items.reduce((a, x) => a + x.split(" ").length, 0) / items.length > 2.6) return null;
  return items;
}

// articles = stretches between contents entries (deepest level present); tags are looked for in the last lines of each
export function detectTags(pages, toc) {
  const N = pages.length;
  let starts = [];
  if (toc && toc.length) { const deep = Math.max(...toc.map(e => e.lvl)); starts = toc.filter(e => e.lvl === deep || toc.length < 4).map(e => e.pdfpage); }
  starts = [...new Set(starts)].sort((a, b) => a - b);
  if (!starts.length) return [];
  if (starts[0] > 1) starts.unshift(1);
  const out = [];
  for (let s = 0; s < starts.length; s++) {
    const from = starts[s], to = (starts[s + 1] || N + 1) - 1;
    // last page(s) of the article that carry text
    let ls = [];
    for (let p = to; p >= from && ls.length < 8; p--) ls = lines(pages[p - 1]).filter(l => !NUMLINE.test(l)).concat(ls);   // page numbers are not content
    const tail = ls.slice(-7);
    let tags = null, used = -1;
    for (let k = tail.length - 1; k >= 0; k--) {
      const l = tail[k];
      if (TAG_LABEL.test(l)) {
        const m = l.match(TAG_LABEL);
        if (m[2].trim()) tags = parseTagLine(l, true);
        else if (tail[k + 1]) tags = parseTagLine(tail.slice(k + 1).join(", "), true);   // label alone, tags on the next line(s)
        if (tags) { used = k; break; }
      }
    }
    if (!tags) { const last = tail[tail.length - 1]; if (last) { const t = parseTagLine(last, false); if (t) { tags = t; used = tail.length - 1; } } }
    if (tags && tags.length) out.push({ from, to, tags, line: tail[used] });
  }
  return out;
}

// ---------------------------------------------------------------- everything together
// raw: PDF pages as strings. opts: { outline, givenLabels, big, pair }
// returns rows ready to store: { page(PDF number), pend, label, h, text, ptag, flag, conf }
export function indexBook(raw, opts = {}) {
  const N = raw.length;
  const { labels, offset, source: lsrc } = pageLabels(raw, opts.givenLabels);
  const { pages: body } = stripRepeats(raw);
  const { toc, source } = buildToc({ outline: opts.outline, pages: body, labels, big: opts.big });
  const heads = headingPerPage(toc, N);
  const tagFound = detectTags(body, toc);
  const ptag = new Array(N).fill("");
  for (const t of tagFound) for (let p = t.from; p <= t.to; p++) ptag[p - 1] = t.tags.join(", ");
  const rows = body.map((text, i) => ({ page: i + 1, pend: i + 1, label: labels[i] || "", h: heads[i] || "", text, ptag: ptag[i], conf: (opts.conf && opts.conf[i]) ?? null, flag: opts.flags?.[i] ? 1 : 0 }));
  return { rows, toc, tags: tagFound, offset, labelSource: lsrc, tocSource: source };
}
