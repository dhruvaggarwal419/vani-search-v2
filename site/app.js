import { fold, foldStr, key, fnv, deva2iast, vnorm } from "./norm.js?v=56b713ad";
import { mountBooks } from "./adminbooks.js?v=56b713ad";
import { fromAdvanced, isExplicit } from "./qparse.js?v=56b713ad";
import { createEngine, classify } from "./search2.js?v=56b713ad";
import { parseDirectNavigationQuery, looksLikeNavigationStart } from "./navcmd.js?v=56b713ad";
import { findRefs, resolveRef, selfKeys } from "./refs.js?v=56b713ad";
import { SEMANTIC } from "./config.js?v=56b713ad";

const $ = (s, el = document) => el.querySelector(s);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const PAGE = 20;

// ---------------------------------------------------------------- data loading
const cache = new Map();
function get(path, type = "json") {
  if (!cache.has(path)) {
    // data files are immutable per build: ?v=<build> lets browser + service worker cache them for good
    const url = path === "manifest.json" ? "data/manifest.json" : `data/${path}?v=${M?.v || ""}`;
    const p = fetch(url, path === "manifest.json" ? { cache: "no-store" } : {}).then(r => {
      if (!r.ok) throw new Error(path + " " + r.status);
      return type === "bin" ? r.arrayBuffer() : type === "text" ? r.text() : r.json();
    });
    p.catch(() => cache.delete(path));
    cache.set(path, p);
  }
  return cache.get(path);
}

let M; // manifest
let PRIOR; // ranking boost per document, from its collection
const bucketCache = new Map();
async function bucket(b) {
  if (bucketCache.has(b)) return bucketCache.get(b);
  const buf = await get(`idx/${b}.bin`, "bin");
  const dv = new DataView(buf), u8 = new Uint8Array(buf), dec = new TextDecoder();
  const n = dv.getUint32(0, true), terms = new Map();
  let p = 4;
  const heads = [];
  for (let i = 0; i < n; i++) {
    const len = u8[p++];
    const t = dec.decode(u8.subarray(p, p + len)); p += len;
    const cnt = dv.getUint32(p, true), bytes = dv.getUint32(p + 4, true); p += 8;
    heads.push([t, cnt, bytes]);
  }
  for (const [t, cnt, bytes] of heads) { terms.set(t, [p, cnt]); p += bytes; }
  const res = { u8, terms };
  bucketCache.set(b, res);
  return res;
}

const postCache = new Map();
async function postings(t) {
  if (postCache.has(t)) return postCache.get(t);
  const { u8, terms } = await bucket(fnv(t) % M.nbIdx);
  const e = terms.get(t);
  let res = { ids: new Uint32Array(0), sc: new Uint32Array(0) };
  if (e) {
    let [p, cnt] = e;
    const ids = new Uint32Array(cnt), sc = new Uint32Array(cnt);
    let id = 0;
    const rd = () => { let v = 0, s = 0, b; do { b = u8[p++]; v |= (b & 0x7f) << s; s += 7; } while (b & 0x80); return v >>> 0; };
    for (let i = 0; i < cnt; i++) { id += rd(); ids[i] = id; sc[i] = rd(); }
    res = { ids, sc };
  }
  postCache.set(t, res);
  return res;
}

// strict queries need every passage of a word, not only the best 5,000 that the ranked index keeps for very common words
const fullBuckets = new Map(), fullCache = new Map();
async function postingsFull(t) {
  const base = await postings(t);
  if (!M.nbFull || base.ids.length < 5000) return base;
  if (fullCache.has(t)) return fullCache.get(t);
  const b = fnv(t) % M.nbFull;
  if (!fullBuckets.has(b)) {
    const buf = await get(`full/${b}.bin`, "bin"), dv = new DataView(buf), u8 = new Uint8Array(buf), dec = new TextDecoder(), terms = new Map(), heads = [];
    const n = dv.getUint32(0, true); let p = 4;
    for (let i = 0; i < n; i++) { const len = u8[p++]; const tt = dec.decode(u8.subarray(p, p + len)); p += len; const cnt = dv.getUint32(p, true), bytes = dv.getUint32(p + 4, true); p += 8; heads.push([tt, cnt, bytes]); }
    for (const [tt, cnt, bytes] of heads) { terms.set(tt, [p, cnt]); p += bytes; }
    fullBuckets.set(b, { u8, terms });
  }
  const { u8, terms } = fullBuckets.get(b), e = terms.get(t);
  if (!e) return base;
  let [p, cnt] = e;
  const ids = new Uint32Array(cnt), sc = new Uint32Array(cnt);
  const rd = () => { let v = 0, s = 0, bb; do { bb = u8[p++]; v |= (bb & 0x7f) << s; s += 7; } while (bb & 0x80); return v >>> 0; };
  let id = 0; for (let i = 0; i < cnt; i++) { id += rd(); ids[i] = id; rd(); }
  const bm = new Map(); for (let i = 0; i < base.ids.length; i++) bm.set(base.ids[i], base.sc[i]);
  const lo = Math.min(...Array.from(base.sc.slice(-50)));
  for (let i = 0; i < cnt; i++) sc[i] = bm.get(ids[i]) ?? lo;      // passages the ranked list left out get its lowest score
  const r = { ids, sc }; fullCache.set(t, r); return r;
}
async function loadVocab(pre) {                       // words starting with `pre`: the commonest 300 (prefix search, devot*)
  const txt = await get(`vocab/${pre.slice(0, 2)}.txt`, "text").catch(() => "");
  const hit = txt.split("\n").filter(l => l.startsWith(pre)).map(l => { const [t, df] = l.split("\t"); return [t, +df]; }).sort((a, b) => b[1] - a[1]);
  return { terms: hit.slice(0, 300).map(x => x[0]), total: hit.length };
}
let ENGINE;
const lex = async k => (await get(`lex/${fnv(k) % M.nbLex}.json`))[k] || {};
const tagNorm = t => foldStr(t).replace(/[^a-z0-9]+/g, " ").trim();
const tagDocs = async t => { const n = tagNorm(t); return (await get(`tag/${fnv(n) % M.nbTag}.json`))[n] || null; };
const meta = async id => (await get(`meta/${Math.floor(id / M.meta)}.json`))[id % M.meta];
async function doc(id) {
  const s = M.docShards;
  let lo = 0, hi = s.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (s[mid] <= id) lo = mid; else hi = mid - 1; }
  return (await get(`doc/${lo}.json`))[id - s[lo]];
}
const collOf = id => M.collections.find(c => id >= c.start && id < c.end);

// ---------------------------------------------------------------- state & URL
const state = { q: "", group: "All", colls: null, related: true, meaning: false, sort: "book", off: new Set(), au: "", xb: null, fullFor: "", adv: false, exact: false };
// state.group: "All", or one or more categories joined by "," (several can be ticked together)
const groupSet = () => (state.group === "All" ? null : new Set(state.group.split(",")));
let GROUPS = [];
let EXTRA_GROUPS = [];   // categories that exist only for admin-added books (e.g. "Research")

function readHash() {
  const h = new URLSearchParams(location.hash.slice(1));
  return { q: h.get("q") || "", d: h.get("d"), tag: h.get("tag"), g: h.get("g") || "All", c: h.get("c"),
    rel: h.get("rel") !== "0", mean: h.get("mean") === "1", sort: h.get("sort") || "book", sortSet: h.has("sort"), off: h.get("off"), ex: h.get("ex") === "1", au: h.get("au") || "", xb: h.get("xb"), adv: h.get("adv") === "1" };
}
function writeHash(extra = {}, push = true) {
  const h = new URLSearchParams();
  for (const [k, v] of Object.entries(extra)) if (v != null && v !== "") h.set(k, v);
  if (!("q" in extra) && state.q && !extra.tag) h.set("q", state.q);
  if (state.group !== "All") h.set("g", state.group);
  if (state.colls) h.set("c", [...state.colls].join(",") || "-");
  if (state.au) h.set("au", state.au);
  if (state.xb) h.set("xb", [...state.xb].join(","));
  if (state.adv) h.set("adv", "1");
  if (!state.related) h.set("rel", "0");
  if (state.meaning) h.set("mean", "1");
  if (state.sort !== "book") h.set("sort", state.sort);
  if (state.exact) h.set("ex", "1");
  if (state.off.size && !extra.d) h.set("off", [...state.off].join(","));
  const s = "#" + h.toString();
  if (s !== location.hash) push ? history.pushState(null, "", s) : history.replaceState(null, "", s);
  route();
}
// filter part of a link, so opening a passage / next verse keeps the chosen filter
function filt() {
  const p = new URLSearchParams();
  if (state.group !== "All") p.set("g", state.group);
  if (state.colls) p.set("c", [...state.colls].join(",") || "-");
  if (state.au) p.set("au", state.au);
  if (state.xb) p.set("xb", [...state.xb].join(","));
  const s = p.toString();
  return s ? "&" + s : "";
}
// who wrote a built-in collection (for the Author filter of Advanced Search)
const authorOf = c => (c.group === "Ācārya commentaries" ? c.name : c.key === "vr" ? "Vālmīki" : "A.C. Bhaktivedanta Swami Prabhupāda");
function enabledColls() {
  if (state.au) {
    const f = foldStr(state.au), base = state.colls || new Set(M.collections.filter(c => !c.hidden && (!groupSet() || groupSet().has(c.group))).map(c => c.key));
    return new Set([...base].filter(k => { const c = M.collections.find(x => x.key === k); return c && foldStr(authorOf(c)).includes(f); }));
  }
  if (state.colls) return state.colls;
  return new Set(M.collections.filter(c => !c.hidden && (!groupSet() || groupSet().has(c.group))).map(c => c.key));
}

// ---------------------------------------------------------------- search
// verse references: BG 2.13 · SB 1.2.6 · CC 1.2.3 or CC Ādi 2.3 (lila 1 Ādi, 2 Madhya, 3 Antya) · CB 1.2.3 (khaṇḍa.chapter.verse) ·
// CK 1.2.3 (prakrama.sarga.verse) · CM 52 (page of the Caitanya-maṅgala PDF) · NOI · KB · Rāmāyaṇa 1.1.6
const REF_RE = /^\s*(bg|b\.?g\.?|gita|bhagavad[- ]?gita|sb|s\.?b\.?|bhagavatam|cc|c\.?c\.?|caitanya[- ]?caritamrta|chaitanya[- ]?caritamrita|cb|c\.?b\.?|caitanya[- ]?bhagavata|chaitanya[- ]?bhagavata|ck|c\.?k\.?|maha-?kavya|caitanya[- ]?carita[- ]?maha-?kavya|cm|c\.?m\.?|caitanya[- ]?mangala|chaitanya[- ]?mangala|noi|kb|ramayana|ramayan|valmiki ramayana|vr)?\s*\.?\s*(adi|madhya|antya)?\s*(?:p\.?|pg\.?|page)?\s*(\d+(?:\.\d+){0,2}(?:\s*-\s*\d+)?)\s*$/i;
const LILA = ["adi", "madhya", "antya"];
async function refLookup(q) {
  const m = foldStr(q).match(REF_RE);
  if (!m) return null;
  let book = (m[1] || "").replace(/[^a-z]/g, "");
  let lila = m[2] || "", num = m[3].replace(/\s/g, "");
  if (["gita", "bhagavadgita"].includes(book)) book = "bg";
  if (book === "bhagavatam") book = "sb";
  if (["ramayan", "vr", "valmikiramayana"].includes(book)) book = "ramayana";
  if (["caitanyacaritamrta", "chaitanyacaritamrita"].includes(book)) book = "cc";
  if (["caitanyabhagavata", "chaitanyabhagavata"].includes(book)) book = "cb";
  if (["mahakavya", "caitanyacaritamahakavya"].includes(book)) book = "ck";
  if (["caitanyamangala", "chaitanyamangala"].includes(book)) book = "cm";
  if (!book) book = lila ? "cc" : (num.split(".").length === 3 ? "sb" : num.includes(".") ? "bg" : "");
  if (!book) return null;
  const R = await get("refs.json");
  const parts = num.split(".");
  // the three Caitanya books count their parts as numbers: CC / CB 1.2.3 = Ādi (1), chapter 2, verse 3; CK 1.2.3 = prakrama 1, sarga 2, verse 3
  if (book === "cc" || book === "cb") {
    if (!lila) {
      if (parts.length < 2 || !(+parts[0] >= 1 && +parts[0] <= 3)) return null;
      lila = LILA[+parts[0] - 1]; num = parts.slice(1).join(".");
    }
  } else if (book === "cm") { lila = ""; num = String(parseInt(num, 10)); book = "cmp."; }
  else if (book === "ck" && parts.length > 3) return null;
  const k = book + lila + num;
  if (R.refs[k] != null) return { ids: R.refs[k], key: k, lectures: R.lectures[k] || [] };
  const pp = num.split("."), last = pp.pop();
  // a chapter alone (CB 1.2, CC Madhya 8, CK 1.2): its first verse
  if ((book === "cc" || book === "cb") && pp.length === 0 || (book === "ck" && pp.length === 1)) {
    const pre = book + lila + num + ".";
    for (const rk of Object.keys(R.refs)) if (rk.startsWith(pre)) return { ids: R.refs[rk], key: rk, lectures: R.lectures[rk] || [] };
  }
  // verse inside a combined range such as bg1.16-18
  const lastN = +last, pre2 = book + lila + pp.join(".") + ".";
  for (const [rk, ids] of Object.entries(R.refs)) {
    if (!rk.startsWith(pre2)) continue;
    const r = rk.slice(pre2.length).match(/^(\d+)-(\d+)$/);
    if (r && lastN >= +r[1] && lastN <= +r[2]) return { ids, key: rk, lectures: R.lectures[rk] || [] };
  }
  return null;
}

async function expandWord(w, related) {
  const k = key(w);
  const e = await lex(k);
  const exp = [{ t: w, w: 1, kind: "word" }];
  const seen = new Set([w]);
  // "Exact words": only the word as typed (upper / lower case and accents do not matter), no spelling variants, no related words
  if (state.exact) return { word: w, key: k, exp, tags: e.t || [] };
  // spelling/inflection variants: keep direct forms of the typed word (lust→lusts) and forms that are not rare
  // look-alikes (mode→"moda", "modi") are dropped: at least 1% as many passages as the commonest form
  const maxDf = Math.max(0, ...(e.v || []).map(x => x[1]));
  const own = (await postings(w)).ids.length;
  for (const [t, df] of (e.v || []).slice(0, 8)) {
    if (seen.has(t)) continue;
    // a Sanskrit form (mustim, kamah) must not pull in the much commoner English word it begins with (must, kam):
    // drop a variant that is the typed word minus two or more letters and 10 times as common
    if (/[mh]$/.test(w) && w.startsWith(t) && w.length - t.length >= 2 && own && df > own * 10) continue;
    if (t.startsWith(w) || w.startsWith(t) || (df >= 3 && df >= maxDf * 0.01)) { seen.add(t); exp.push({ t, w: 0.8, kind: "variant" }); }
  }
  if (related) for (const t of (e.r || []).slice(0, 8)) if (!seen.has(t)) { seen.add(t); exp.push({ t, w: 0.45, kind: "related" }); }
  return { word: w, key: k, exp, tags: e.t || [] };
}

async function search(q) {
  const text = deva2iast(q);
  const required = new Set();
  for (const m of text.matchAll(/"([^"]+)"/g)) fold(m[1], false).forEach(w => required.add(w));
  const words = [...new Set(fold(text, false))];
  if (!words.length) return null;
  const groups = await Promise.all(words.map(w => expandWord(w, state.related)));
  for (const g of groups) g.exp = g.exp.filter(e => e.kind === "word" || !state.off.has(e.t));
  const N = M.n;
  const total = new Float32Array(N), matched = new Uint8Array(N), reqHit = new Uint8Array(N);
  await Promise.all(groups.flatMap(g => g.exp.map(e => postings(e.t))));
  for (const g of groups) {
    const best = new Float32Array(N);
    for (const e of g.exp) {
      const { ids, sc } = await postings(e.t);
      e.df = ids.length;
      for (let i = 0; i < ids.length; i++) { const v = sc[i] * e.w; if (v > best[ids[i]]) best[ids[i]] = v; }
    }
    const req = required.has(g.word);
    for (let i = 0; i < N; i++) if (best[i] > 0) { total[i] += best[i]; matched[i]++; if (req) reqHit[i]++; }
  }
  // a document carrying the query itself as an AI tag is a strong match
  const tagHit = await tagDocs(text.replace(/"/g, ""));
  let maxS = 0;
  for (let i = 0; i < N; i++) if (total[i] > maxS) maxS = total[i];
  const tagSet = new Set(tagHit ? tagHit[1] : []);
  const G = groups.length, nReq = required.size;
  // words typed side by side are ALL needed (AND). A word that is in no passage at all cannot be needed.
  const liveG = groups.filter(g => g.exp.some(e => e.df > 0)).length, andMode = liveG >= 2;
  const all = [], full = [];
  for (let i = 0; i < N; i++) {
    if (!total[i] && !tagSet.has(i)) continue;
    if (nReq && reqHit[i] < nReq) continue;
    let s = total[i] * Math.pow(matched[i] / G, 2);
    if (tagSet.has(i)) s += maxS * 0.35;
    s *= PRIOR[i];
    all.push([i, s]);
    if (matched[i] >= liveG || tagSet.has(i)) full.push([i, s]);
  }
  // nothing has every word: show the passages with some of them, and say so
  const hits = andMode && full.length ? full : all;
  return { groups, hits, tagHit, relaxed: andMode && !full.length && all.length > 0 };
}

// ---------------------------------------------------------------- meaning search (Supabase)
const MIN_SIM = SEMANTIC.minSim ?? 0.8; // gte-small cosine; below this the match is usually unrelated (see build/calibrate_semantic.py)
async function semantic(q) {
  try {
    const r = await fetch(SEMANTIC.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${SEMANTIC.anonKey}`, apikey: SEMANTIC.anonKey },
      body: JSON.stringify({ q, k: 100 }),
    });
    if (!r.ok) throw new Error(r.status);
    const { ids, sims } = await r.json();
    return ids.filter((_, i) => sims[i] >= MIN_SIM);
  } catch (e) {
    console.warn("meaning search failed", e);
    return null;
  }
}
// Reciprocal-rank fusion of keyword hits and meaning hits, then the book-order boost.
function fuse(hits, vecIds) {
  const kw = [...hits].sort((a, b) => b[1] - a[1]);
  const sc = new Map();
  kw.forEach(([id], r) => sc.set(id, 1 / (60 + r)));
  const vecOnly = new Set();
  vecIds.forEach((id, r) => {
    if (!sc.has(id)) vecOnly.add(id);
    sc.set(id, (sc.get(id) || 0) + 1 / (60 + r));
  });
  return { hits: [...sc].map(([id, s]) => [id, s * PRIOR[id]]), vecOnly };
}

function filterSort(hits) {
  const en = enabledColls();
  const ok = M.collections.filter(c => en.has(c.key));
  const counts = {};
  for (const g of GROUPS) counts[g] = 0;
  const out = [];
  for (const h of hits) {
    const c = collOf(h[0]);
    if (c.hidden) continue;
    counts[c.group]++;
    counts.All = (counts.All || 0) + 1;
    if (ok.includes(c)) out.push(h);
  }
  return { list: out, counts };
}
// "Book order": the books in their order (Bhagavad-gītā, Bhāgavatam canto 1 chapter 1, 2 …), lectures / conversations / letters by date
async function sortList(list, how = state.sort) {
  if (how === "rel") return list.sort((a, b) => b[1] - a[1]);
  if (how === "book") {
    const D = await get("dates.json"), ci = new Map();
    const idx = id => { const c = collOf(id); if (!ci.has(c)) ci.set(c, M.collections.indexOf(c)); return ci.get(c); };
    const dated = c => ["Lectures", "Conversations & walks", "Letters"].includes(M.collections[c].group);
    return list.sort((a, b) => {
      const x = idx(a[0]), y = idx(b[0]);
      if (x !== y) return x - y;
      if (dated(x)) { const p = D[a[0]] || "", q = D[b[0]] || ""; if (p !== q) return !p ? 1 : !q ? -1 : p < q ? -1 : 1; }
      return a[0] - b[0];
    });
  }
  const D = await get("dates.json");
  const dir = how === "old" ? 1 : -1;
  return list.sort((a, b) => {
    const x = D[a[0]] || "", y = D[b[0]] || "";
    if (!x !== !y) return x ? -1 : 1;
    return x === y ? b[1] - a[1] : (x < y ? -dir : dir);
  });
}

// ---------------------------------------------------------------- highlighting
function makeMatcher(groups) {
  const terms = new Set(), keys = new Set();
  for (const g of groups || []) { keys.add(g.key); for (const e of g.exp) { terms.add(e.t); keys.add(key(e.t)); } }
  return w => { const f = foldStr(w).replace(/[^a-z0-9]/g, ""); return f && (terms.has(f) || keys.has(key(f))); };
}
function hlPlain(text, isHit) {
  if (!isHit) return esc(text);
  return String(text).split(/([\p{L}\p{M}\p{N}]+)/u).map((p, i) => (i % 2 && isHit(p) ? `<mark>${esc(p)}</mark>` : esc(p))).join("");
}
// Scripture references in the text (BG 2.2, SB 1.2.6, CC Madhya 24.257 ...) become links to that verse in our reader (render time only; the stored text is not changed).
// REFS is refs.json (loaded at start and by the reader); a reference whose verse is not in our data stays plain text; a verse does not link to itself.
let REFS = null, SELF_REFS = new Set();
const refsReady = () => (REFS ? Promise.resolve(REFS) : get("refs.json").then(r => (REFS = r)).catch(() => null));
function hl(text, isHit, noRefs) {
  text = String(text);
  if (noRefs || !REFS || !/\d\.\d/.test(text)) return hlPlain(text, isHit);
  const refs = findRefs(text);
  if (!refs.length) return hlPlain(text, isHit);
  let out = "", pos = 0;
  for (const r of refs) {
    const x = resolveRef(r, REFS, collOf);
    if (!x || SELF_REFS.has(x.key)) continue;
    out += hlPlain(text.slice(pos, r.start), isHit) + `<a class="xref" href="#d=${x.id}" title="Open ${esc(r.label)}">${hlPlain(r.label, isHit)}</a>`;
    pos = r.end;
  }
  return out + hlPlain(text.slice(pos), isHit);
}
function contextLines(d, isHit, max = 2) {
  const out = [];
  for (const f of ["tl", "b", "sy"]) {
    if (!d[f]) continue;
    for (const sent of d[f].split(/(?<=[.!?;])\s+|\n/)) {
      if (sent.length < 20) continue;
      const words = sent.split(/[^\p{L}\p{M}\p{N}]+/u);
      if (words.some(isHit)) {
        out.push(sent.length > 260 ? sent.slice(0, 257) + "…" : sent);
        if (out.length >= max) return out;
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------- śloka search
const SKT = /[\u0900-\u097fāīūṛṝḷṅñṇṭḍśṣṁṃḥ]/i;
// the verse search joins the typed words into one string, so it only runs for Sanskrit-looking input, never for an English sentence
const looksSanskrit = q => SKT.test(q) || (q.trim().split(/\s+/).length >= 3 && vnorm(q).length >= 12 && fold(deva2iast(q), false).length === q.trim().split(/\s+/).length);
async function shlokaSearch(q) {
  const qn = vnorm(deva2iast(q));
  if (qn.length < 6) return [];
  const S = await get("shloka.json");
  let hits = [];
  for (const [id, s] of S) if (s.includes(qn)) hits.push([id, 2 * PRIOR[id]]);
  if (hits.length < 3) {
    // words in another order / with different sandhi: count how many typed words occur
    const ws = [...new Set(deva2iast(q).split(/[\s,;।॥|-]+/).map(vnorm).filter(w => w.length >= 3))];
    if (ws.length >= 2) {
      const need = Math.max(2, Math.ceil(ws.length * 0.7));
      const seen = new Set(hits.map(h => h[0]));
      for (const [id, s] of S) {
        if (seen.has(id)) continue;
        let n = 0;
        for (const w of ws) if (s.includes(w)) n++;
        if (n >= need) hits.push([id, (n / ws.length) * PRIOR[id]]);
      }
    }
  }
  return hits.sort((a, b) => b[1] - a[1]).slice(0, 12).map(h => h[0]);
}
// the verse line(s) that best match what was typed, for display
function bestLines(tr, q) {
  const ws = deva2iast(q).split(/\s+/).map(vnorm).filter(w => w.length >= 3);
  const lines = tr.split("\n");
  const sc = lines.map(l => { const v = vnorm(l); return ws.filter(w => v.includes(w)).length; });
  const m = Math.max(...sc);
  return lines.filter((_, i) => sc[i] === m && m > 0).slice(0, 2);
}

// ---------------------------------------------------------------- saved passages, feedback, sharing
const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};
// saved ids: built-in passage = its id, added-book page = -(page id)
const docHref = id => (id < 0 ? `#x=${-id}` : `#d=${id}`);
function toast(msg) {
  const t = document.createElement("div");
  t.className = "toast"; t.textContent = msg;
  document.body.appendChild(t);
  setTimeout(() => t.remove(), 2200);
}
// ---------------------------------------------------------------- Bookmarks and History (they replace the old Saved passages and Reviews stars)
// A location is {h: "#d=123" (the link that reopens it), t: title, b: book, s: chapter / page line}. Signed-in users (v1) keep both lists in
// their account; everyone else, and v2, keeps them on this device. History = the 25 most recent different places read.
const HAS_ACCOUNTS = !!document.querySelector("#noteslink");
const acct = () => HAS_ACCOUNTS && ["user", "admin"].includes(auth.get()?.role);
const locList = k => store.get(k, []);
const isBookmarked = h => locList("bookmarks").some(x => x.h === h);
let CUR = null;                                           // the reading location on screen
function updateSavedCount() { const n = locList("bookmarks").length, e = $("#bm-n"); if (e) e.textContent = n ? n : ""; }
function trackLocation(l) {
  CUR = l;
  const hist = [{ ...l, ts: Date.now() }, ...locList("history").filter(x => x.h !== l.h)].slice(0, 25);   // same place again: moved to the top, never doubled
  store.set("history", hist);
  if (acct()) api("/api/history", l).catch(() => {});
  document.querySelectorAll("#bmk,#xsave").forEach(b => { const on = isBookmarked(l.h); b.textContent = on ? "🔖 Bookmarked" : "🔖 Bookmark"; b.setAttribute("aria-pressed", on); });
}
function bookmarkHere() {
  if (!CUR) { toast("Open a passage first, then save a bookmark."); return false; }
  const B = locList("bookmarks");
  if (B.some(x => x.h === CUR.h)) { toast("Already in your bookmarks: " + CUR.t.slice(0, 50)); return true; }
  B.unshift({ ...CUR, ts: Date.now() }); store.set("bookmarks", B); updateSavedCount();
  if (acct()) api("/api/bookmarks", CUR).catch(() => {});
  toast("🔖 Bookmark saved: " + CUR.t.slice(0, 50));
  document.querySelectorAll("#bmk,#xsave").forEach(b => { b.textContent = "🔖 Bookmarked"; b.setAttribute("aria-pressed", true); });
  return true;
}
function removeBookmark(h) {
  store.set("bookmarks", locList("bookmarks").filter(x => x.h !== h)); updateSavedCount();
  if (acct()) api("/api/bookmarks/delete", { h }).catch(() => {});
}
// after signing in: what this device has is added to the account, and the account's lists come back here
async function syncLocations() {
  if (!acct()) return;
  try {
    for (const k of ["bookmarks", "history"]) {
      const srv = (await api("/api/" + k)).items || [], mine = locList(k), seen = new Set(srv.map(x => x.h));
      for (const x of mine) if (!seen.has(x.h)) { await api(k === "history" ? "/api/history" : "/api/bookmarks", x).catch(() => {}); }
      const all = [...srv, ...mine.filter(x => !seen.has(x.h))].sort((a, b) => (b.ts || 0) - (a.ts || 0));
      store.set(k, k === "history" ? all.slice(0, 25) : all);
    }
    updateSavedCount();
  } catch {}
}
// the old "Saved passages" become bookmarks (once; nothing is deleted)
function migrateSaved() {
  if (store.get("saved_migrated", false)) return;
  const old = store.get("saved", []);
  if (old.length) {
    const B = locList("bookmarks");
    for (const x of old) { const h = x.id < 0 ? `#x=${-x.id}` : `#d=${x.id}`; if (!B.some(b => b.h === h)) B.push({ h, t: x.t, b: x.c || "", s: x.sub || "", ts: x.at || Date.now() }); }
    store.set("bookmarks", B);
  }
  store.set("saved_migrated", true);
}
const whenText = ts => { try { return new Date(ts).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }); } catch { return ""; } };
const locCard = (x, del) => `<li class="card loc-card"><div class="head"><span class="badge">${esc(x.b || "")}</span><h3><a href="${esc(x.h)}">${esc(x.t)}</a></h3><span class="when">${esc(whenText(x.ts))}</span></div>
  ${x.s ? `<p class="when">${esc(x.s)}</p>` : ""}${del ? `<div class="foot-row"><span></span><button type="button" class="btn small" data-delbm="${esc(x.h)}">Delete</button></div>` : ""}</li>`;
async function bookmarksView() {
  document.title = "Bookmarks — Vāṇī Search";
  const paint = () => {
    const B = locList("bookmarks");
    view().innerHTML = `<h2 class="page">🔖 Bookmarks <span class="n">${B.length}</span></h2>
      <p class="status">${acct() ? "Saved in your account." : "Saved on this device." + (HAS_ACCOUNTS ? " Log in to keep them in your account." : "")} Open a passage and press 🔖 Bookmark at the top.</p>
      ${B.length ? `<ul class="results">${B.map(x => locCard(x, true)).join("")}</ul>` : `<p class="empty">No bookmarks yet.</p>`}`;
    view().querySelectorAll("[data-delbm]").forEach(b => b.onclick = () => { removeBookmark(b.dataset.delbm); paint(); });
  };
  await syncLocations(); paint();
}
async function historyView() {
  document.title = "History — Vāṇī Search";
  await syncLocations();
  const H = locList("history");
  view().innerHTML = `<h2 class="page">🕘 History <span class="n">${H.length}</span></h2>
    <p class="status">The last 25 different places you read, newest first. ${acct() ? "Kept in your account." : "Kept on this device."}</p>
    ${H.length ? `<ul class="results">${H.map(x => locCard(x, false)).join("")}</ul><p><button type="button" class="btn" id="clear-hist">Clear history</button></p>` : `<p class="empty">Nothing yet: the places you read will appear here.</p>`}`;
  $("#clear-hist")?.addEventListener("click", () => { store.set("history", []); if (acct()) api("/api/history/clear", {}).catch(() => {}); historyView(); });
}
function bindBookmarkMenu() {
  const btn = $("#bm-btn"); if (!btn) return;
  const menu = document.createElement("div"); menu.id = "bm-menu"; menu.className = "bm-menu"; menu.hidden = true; menu.setAttribute("role", "menu");
  menu.innerHTML = `<button type="button" role="menuitem" data-bm="save">🔖 Save bookmark</button><a role="menuitem" href="#bookmarks" data-bm="list">📚 See bookmarks list</a>`;
  document.body.appendChild(menu);
  const place = () => { const r = btn.getBoundingClientRect(); menu.style.top = (window.scrollY + r.bottom + 6) + "px"; menu.style.left = Math.max(8, Math.min(window.innerWidth - 230, r.right - 220)) + "px"; };
  const close = () => { menu.hidden = true; btn.setAttribute("aria-expanded", "false"); };
  btn.onclick = e => { e.stopPropagation(); menu.hidden = !menu.hidden; btn.setAttribute("aria-expanded", String(!menu.hidden)); place(); };
  menu.onclick = e => { const b = e.target.closest("[data-bm]"); if (!b) return; if (b.dataset.bm === "save") bookmarkHere(); close(); };
  document.addEventListener("click", e => { if (!menu.hidden && !menu.contains(e.target) && e.target !== btn) close(); });
  document.addEventListener("keydown", e => { if (e.key === "Escape") close(); });
  window.addEventListener("resize", close);
}
async function sendFeedback(q, doc, vote) {
  try {
    await fetch("/api/feedback", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ q, doc, vote }) });
  } catch {}
}
function shareText(d) {
  const lines = [d.r || d.t];
  const c = collOf(M.collections.find(x => x.key === d.c)?.start ?? 0);
  if (d.tr) lines.push("", d.tr);
  if (d.tl && !isVedabase(c, d)) lines.push("", d.tl);
  else if (d.s) lines.push("", d.s.slice(0, 400) + (d.s.length > 400 ? "…" : ""));
  if (d.cr) lines.push("", d.cr);
  lines.push("", d.u || location.href);
  return lines.join("\n");
}
async function share(d, link) {
  const text = shareText(d);
  if (navigator.share) { try { await navigator.share({ title: d.r || d.t, text, url: link }); return; } catch (e) { if (e.name === "AbortError") return; } }
  window.open("https://wa.me/?text=" + encodeURIComponent(text + "\n\nRead on Vāṇī Search: " + link), "_blank", "noopener");
}

// our own PDF viewer: opens the right 50-page part at the page, marks the passage start and the search words
function pdfLink(d, q) {
  const p = d.pdf ? new URLSearchParams({ file: d.pdf, p: d.pdfp, t: d.r || d.t, h: d.r })
    : new URLSearchParams({ f: Math.floor(d.pp / 50), p: (d.pp % 50) + 1, t: d.r || d.t });
  if (!d.pdf && d.r && !/\(part \d+\)/.test(d.t)) {
    const m = d.r.match(/^(BG|SB) ([\d.\-]+)/);
    if (m) p.set("h", m[1] === "BG" ? `Bg ${m[2]}` : `${m[2]} #dvn`);
  }
  if (q && !REF_RE.test(foldStr(q))) p.set("q", fold(deva2iast(q), false).join(","));
  return `pdf.html?${p}`;
}

// ---------------------------------------------------------------- books added by the admin (searched on the server)
let XBOOKS = null;
async function xbooks() {
  if (!XBOOKS) XBOOKS = fetch("/api/books").then(r => r.json()).then(j => j.books || []).catch(() => []);
  return XBOOKS;
}
async function xsearch(groups) {
  const bs = await xbooks();
  if (!bs.length || !groups?.length || state.colls) return [];
  const grp = state.group === "All" ? "" : state.group;
  if (grp && !bs.some(b => groupSet().has(b.grp))) return [];
  const q = groups.map(g => g.exp.map(e => e.t).filter(t => /^[a-z0-9]+$/.test(t)).join(" ")).join("|");
  try { return (await (await fetch(`/api/xsearch?q=${encodeURIComponent(q)}${grp ? "&grp=" + encodeURIComponent(grp) : ""}`)).json()).hits || []; }
  catch { return []; }
}
// "p. 23 (PDF 31)": printed page number first, PDF page number second
function plabel(p) {
  const pdf = p.pend && p.pend > p.page ? `${p.page}–${p.pend}` : `${p.page}`;
  if (!p.label) return `PDF p. ${pdf}`;
  return `p. ${p.label}${p.pend && p.pend > p.page ? "…" : ""}${String(p.label) !== pdf ? ` (PDF ${pdf})` : ""}`;
}
const tagChips = t => (t || "").split(", ").filter(Boolean).map(x => `<a class="chip tag" href="#q=${encodeURIComponent(x)}">${esc(x)}</a>`).join("");
// books added by the admin: the same query in the same mode (strict tree -> FTS5, long question -> candidate list reranked here)
async function xsearchFor(res, mode, q) {
  const bs = await xbooks();
  if (!bs.length) return [];
  const books = state.xb ? [...state.xb] : [];
  if (state.colls && !state.xb) return [];                         // only built-in collections were chosen
  const grps = state.group === "All" ? [] : [...groupSet()];
  if (grps.length && !bs.some(b => groupSet().has(b.grp))) return [];
  const body = { grps, books, author: state.au };
  const live = res.groups.filter(g => g.exp.length);
  const ok = t => /^[a-z0-9]+$/.test(t);
  try {
    if (mode === "strict") {
      const notes = []; const ast = await ENGINE.serverAst(res.ast, notes);
      if (!ast) return [];
      body.ast = ast;
    } else if (mode === "long") {
      body.mode = "any"; body.groups = live.map(g => g.exp.map(e => e.t).filter(ok).slice(0, 14)).filter(g => g.length).slice(0, 40);
    } else {
      body.mode = "groups"; body.groups = live.map(g => g.exp.map(e => e.t).filter(ok).slice(0, 12)).filter(g => g.length).slice(0, 8);
      if (!state.xb && !state.au) return xsearch(res.groups);        // unchanged old call
    }
    const r = await fetch("/api/xsearch2", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const hits = (await r.json()).hits || [];
    if (mode === "long") {
      const g = live.map(x => ({ ...x }));
      for (const x of g) x.imp = x.imp || 1;
      const lg = await ENGINE.longGroups(q, state.related, state.off);
      return hits.map(h => ({ ...h, sc: ENGINE.scoreText(h.text || "", lg.groups, lg.content) })).filter(h => h.sc > 0).sort((a, b) => b.sc - a.sc).slice(0, 40);
    }
    return hits;
  } catch { return []; }
}
const xsnip = s => esc(s).replace(/\[\[/g, "<mark>").replace(/\]\]/g, "</mark>");

// ---------------------------------------------------------------- login (administrator / guest) and admin panel
const auth = {
  get() { return store.get("auth", null); },
  set(v) { store.set("auth", v); paintLogin(); },
};
async function api(path, body) {
  const a = auth.get();
  const r = await fetch(path, { method: body ? "POST" : "GET", headers: { "Content-Type": "application/json", ...(a?.token ? { Authorization: "Bearer " + a.token } : {}) },
    body: body && JSON.stringify(body) });
  const raw = await r.text();
  let j = {}; try { j = JSON.parse(raw); } catch {}
  if (r.status === 401 && a?.role === "admin" && path.startsWith("/api/admin/")) { auth.set(null); throw new Error("Your login has expired — please log in again."); }
  if (!r.ok) throw new Error(j.error || `Server error ${r.status}${raw && !raw.startsWith("{") ? " — " + raw.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 140) : ""}`);
  return j;
}
function paintLogin() {
  const a = auth.get();
  $("#login").innerHTML = a ? `${a.role === "admin" ? "⚙" : "👤"} <span class="lbl">${esc(a.name)}</span>` : `⚙ <span class="lbl">Admin</span>`;
  $("#adminlink").hidden = a?.role !== "admin";
}
function loginDialog() {
  const a = auth.get();
  const box = document.createElement("div");
  box.className = "modal";
  if (a) {
    box.innerHTML = `<div class="modal-in"><h3>${a.role === "admin" ? "⚙ Administrator" : "👤 Guest"}: ${esc(a.name)}</h3>
      ${a.role === "admin" ? `<p><a class="btn primary" href="#admin" id="go-admin">Open admin panel</a></p>` : ""}
      <button class="btn" id="logout">Log out</button> <button class="btn" id="m-close">Close</button></div>`;
  } else {
    box.innerHTML = `<div class="modal-in" role="dialog" aria-label="Login"><img src="icons/icon-192.png" alt="" width="48" height="48"><h3>Login</h3>
      <div class="tabs2"><button class="btn primary" data-lt="admin">Administrator</button><button class="btn" data-lt="guest">Guest</button></div>
      <form id="lf-admin" class="lform"><input id="la-name" placeholder="Name (optional)" autocomplete="username" maxlength="60">
        <input id="la-pw" type="password" placeholder="Password" autocomplete="current-password" required>
        <button class="btn primary">Login as administrator</button><span class="when" id="la-msg"></span></form>
      <form id="lf-guest" class="lform" hidden><input id="lg-name" placeholder="Your name" maxlength="60" required>
        <button class="btn primary">Continue as guest</button><span class="when">Guests can search, save and review — no password needed.</span></form>
      <button class="btn" id="m-close" style="margin-top:8px">Close</button></div>`;
  }
  document.body.appendChild(box);
  const close = () => box.remove();
  box.onclick = e => { if (e.target === box) close(); };
  $("#m-close", box).onclick = close;
  if (a) {
    $("#logout", box).onclick = async () => { if (a.role === "admin") await api("/api/logout", {}).catch(() => {}); auth.set(null); close(); if (location.hash === "#admin") location.hash = ""; };
    const ga = $("#go-admin", box); if (ga) ga.onclick = close;
    return;
  }
  box.querySelectorAll("[data-lt]").forEach(b => b.onclick = () => {
    box.querySelectorAll("[data-lt]").forEach(x => x.classList.toggle("primary", x === b));
    $("#lf-admin", box).hidden = b.dataset.lt !== "admin"; $("#lf-guest", box).hidden = b.dataset.lt !== "guest";
  });
  $("#lf-admin", box).onsubmit = async e => {
    e.preventDefault();
    const msg = $("#la-msg", box); msg.textContent = "Checking…";
    try {
      const r = await api("/api/login", { name: $("#la-name", box).value.trim(), password: $("#la-pw", box).value });
      auth.set({ role: "admin", name: r.name, token: r.token, root: r.root });
      close(); location.hash = "admin";
    } catch (err) { msg.textContent = err.message; }
  };
  $("#lf-guest", box).onsubmit = e => {
    e.preventDefault();
    auth.set({ role: "guest", name: $("#lg-name", box).value.trim() });
    close();
  };
  setTimeout(() => $("#la-name", box)?.focus(), 50);
}

// ---- admin panel (inside the site)
let adminTab = "approved";
async function adminView() {
  const a = auth.get();
  document.title = "Admin — Vāṇī Search";
  if (a?.role !== "admin") { view().innerHTML = `<p class="empty">Please <a href="#" id="needlogin">log in as administrator</a>.</p>`; $("#needlogin").onclick = e => { e.preventDefault(); loginDialog(); }; return; }
  const tabs = [["approved", "Reviews"], ["feedback", "Result feedback 👍/👎"], ["books", "📚 Add / manage books"], ["admins", "👥 Administrators"], ["lettertopics", "🏷 Letter topics"]];
  view().innerHTML = `<h2 class="page">⚙ Admin <span class="n">logged in as ${esc(a.name)}</span></h2>
    <div class="tabs2">${tabs.map(([k, l]) => `<button class="btn ${k === adminTab ? "primary" : ""}" data-at="${k}">${l}</button>`).join("")}</div><div id="adm"><p class="status"><span class="spin"></span> Loading…</p></div>`;
  view().querySelectorAll("[data-at]").forEach(b => b.onclick = () => { adminTab = b.dataset.at; adminView(); });
  const out = $("#adm");
  try {
    if (adminTab === "books") return adminBooks(out);
    if (adminTab === "lettertopics") return adminLetterTopics(out);
    if (adminTab === "admins") return adminAdmins(out);
    if (adminTab === "feedback") {
      const { feedback } = await api("/api/admin/feedback");
      out.innerHTML = feedback.length ? `<p class="when">Searches with the most 👎 first — use these to improve ranking.</p><table class="tbl"><tr><th>Search</th><th>Passage</th><th>Score</th><th>Votes</th></tr>${feedback.map(f =>
        `<tr><td>${esc(f.q)}</td><td><a href="#d=${f.doc}&q=${encodeURIComponent(f.q)}">#${f.doc}</a></td><td>${f.score}</td><td>${f.n}</td></tr>`).join("")}</table>` : `<p class="empty">No feedback yet.</p>`;
      return;
    }
    const { reviews } = await api("/api/admin/reviews?status=" + adminTab);
    out.innerHTML = reviews.length ? `<table class="tbl"><tr><th>When</th><th>★</th><th>Who</th><th>Review</th><th></th></tr>${reviews.map(r =>
      `<tr><td>${esc(r.created)}</td><td>${r.rating}</td><td>${esc(r.name)}<br><small>${esc(r.role)} ${esc(r.place)}</small></td><td>${esc(r.text)}</td>
       <td>${adminTab === "pending" ? `<button class="btn small primary" data-ra="approve" data-id="${r.id}">Approve</button> ` : ""}<button class="btn small" data-ra="delete" data-id="${r.id}">Delete</button></td></tr>`).join("")}</table>` : `<p class="empty">Nothing here.</p>`;
    out.onclick = async e => {
      const b = e.target.closest("[data-ra]");
      if (!b || (b.dataset.ra === "delete" && !confirm("Delete this review?"))) return;
      await api("/api/admin/review", { id: +b.dataset.id, action: b.dataset.ra }); adminView();
    };
  } catch (err) { out.innerHTML = `<p class="empty">${esc(err.message)}</p>`; }
}

async function adminAdmins(out) {
  const { admins } = await api("/api/admin/admins");
  out.innerHTML = `<form class="review-form" id="addadm"><div class="lbl">Add an administrator</div>
      <div class="row3"><input id="na-name" placeholder="Name (used to log in)" maxlength="60" required><input id="na-pw" type="password" placeholder="Password (8+ characters)" minlength="8" autocomplete="new-password" required></div>
      <button class="btn primary">Add administrator</button> <span class="when" id="na-msg"></span>
      <p class="when">Tell them their name and password privately. The master password (ADMIN_TOKEN) always works too.</p></form>
    <table class="tbl"><tr><th>Name</th><th>Added</th><th>Added by</th><th></th></tr>
    <tr><td><b>admin</b> (master password)</td><td>—</td><td>—</td><td></td></tr>
    ${admins.map(x => `<tr><td>${esc(x.name)}</td><td>${esc(x.created)}</td><td>${esc(x.created_by || "")}</td><td><button class="btn small" data-del="${x.id}">Remove</button></td></tr>`).join("")}</table>`;
  $("#addadm").onsubmit = async e => {
    e.preventDefault();
    try { await api("/api/admin/admins", { name: $("#na-name").value.trim(), password: $("#na-pw").value }); adminView(); }
    catch (err) { $("#na-msg").textContent = err.message; }
  };
  out.querySelectorAll("[data-del]").forEach(b => b.onclick = async () => {
    if (!confirm("Remove this administrator?")) return;
    try { await api("/api/admin/admins/delete", { id: +b.dataset.del }); adminView(); } catch (err) { alert(err.message); }
  });
}

// legacy "Balaram" Sanskrit font (Kåñëa) -> Unicode (Kṛṣṇa), for uploaded PDFs
// adding books (PDF / OCR / contents index / tags / review) lives in adminbooks.js
const adminBooks = out => mountBooks(out, { $, esc, api, toast, adminView, resetBooks: () => { XBOOKS = null; } });

// ---------------------------------------------------------------- v2 page rules
// Lectures/talks: summary + tags + "Listen Now" (ID from the lecture CSV), no transcript.
// Books & letters (vedabase.io sources): Sanskrit + transliteration + summary + tags, read the rest on Vedabase.io.
// Other Scriptures (Rāmāyaṇa): full text, unchanged.
const LISTEN_URL = id => `https://ipb-proj.github.io/app-url-route/?id=${encodeURIComponent(id)}`;
const isTalk = c => c.group === "Lectures" || c.group === "Conversations & walks";
const isVedabase = (c, d) => (c.group === "Books" || c.group === "Letters") && /^https:\/\/vedabase\.io\//.test(d.u || "");
const vedabaseBtn = d => `<a class="btn primary vb" href="${esc(d.u)}">Open in Vedabase.io ↗</a>`;

// ---------------------------------------------------------------- views
const view = () => $("#view");
let searchToken = 0;

function stars(n) { return "★★★★★".slice(0, Math.round(n)) + "☆☆☆☆☆".slice(0, 5 - Math.round(n)); }

async function home() {
  document.title = "Vāṇī Search";
  // home page = search bar + book selector (page header) and the Library right below them
  view().innerHTML = `<section id="home-lib" class="home-lib"><h2 class="page">📚 Library</h2><div id="home-lib-body"><p class="status"><span class="spin"></span> Loading books…</p></div></section>
    <div id="rev-teaser"></div>`;
  xbooks().then(added => { const b = $("#home-lib-body"); if (b) b.innerHTML = libraryGrid(added); });
  try {
    const r = await (await fetch("/api/reviews")).json();
    if (r.count) $("#rev-teaser").innerHTML = `<a class="votd rev" href="#reviews"><div class="lbl">What devotees say · ${stars(r.avg)} ${r.avg} (${r.count})</div>
      <p>“${esc(r.reviews[0].text.slice(0, 220))}${r.reviews[0].text.length > 220 ? "…" : ""}” — ${esc(r.reviews[0].name || "a devotee")}${r.reviews[0].place ? ", " + esc(r.reviews[0].place) : ""}</p></a>`;
  } catch {}
}


async function reviewsView() {
  document.title = "Reviews — Vāṇī Search";
  view().innerHTML = `<h2 class="page">★ Reviews</h2>
    <form class="review-form" id="rf">
      <div class="lbl">How useful is Vāṇī Search for you?</div>
      <div class="rate" role="radiogroup" aria-label="Rating">${[1, 2, 3, 4, 5].map(n => `<button type="button" data-r="${n}" aria-label="${n} star">★</button>`).join("")}</div>
      <textarea id="rt" maxlength="1500" rows="4" placeholder="Your experience, or what we should improve (e.g. a search that did not find what you expected)" required></textarea>
      <div class="row3">
        <input id="rn" maxlength="60" placeholder="Name (optional)">
        <input id="rp" maxlength="60" placeholder="City / temple (optional)">
        <select id="rr"><option value="">I am a…</option><option>Devotee</option><option>Teacher / preacher</option><option>Student</option><option>Other</option></select>
      </div>
      <input id="rw" class="hp" tabindex="-1" autocomplete="off" aria-hidden="true" placeholder="website">
      <button class="btn primary" type="submit">Send review</button> <span id="rmsg" class="when"></span>
      <p class="when">Your review appears below right away.</p>
    </form>
    <div id="rlist"><p class="status"><span class="spin"></span> Loading reviews…</p></div>`;
  const me = auth.get();
  if (me?.name && me.name !== "admin") $("#rn").value = me.name;
  let rating = 0;
  const paint = () => view().querySelectorAll(".rate button").forEach(b => b.classList.toggle("on", +b.dataset.r <= rating));
  view().querySelectorAll(".rate button").forEach(b => b.onclick = () => { rating = +b.dataset.r; paint(); });
  $("#rf").onsubmit = async e => {
    e.preventDefault();
    const msg = $("#rmsg");
    if (!rating) { msg.textContent = "Please choose 1–5 stars."; return; }
    msg.textContent = "Sending…";
    try {
      const r = await fetch("/api/review", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ rating, text: $("#rt").value, name: $("#rn").value, place: $("#rp").value, role: $("#rr").value, website: $("#rw").value }) });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || "Could not send");
      $("#rf").innerHTML = `<p class="thanks">🙏 Thank you for your review! Hare Kṛṣṇa.</p>`;
      setTimeout(reviewsView, 1500);
    } catch (err) { msg.textContent = err.message === "Failed to fetch" ? "No internet connection — please try again." : err.message; }
  };
  try {
    const r = await (await fetch("/api/reviews")).json();
    $("#rlist").innerHTML = r.count ? `<p class="status">${stars(r.avg)} <b>${r.avg}</b> from ${r.count} review${r.count > 1 ? "s" : ""}</p>
      <ul class="results">${r.reviews.map(x => `<li class="card review"><div class="head"><span class="stars">${stars(x.rating)}</span><b>${esc(x.name || "A devotee")}</b><span class="when">${[x.role, x.place, x.created.slice(0, 10)].filter(Boolean).map(esc).join(" · ")}</span></div><p>${esc(x.text)}</p></li>`).join("")}</ul>`
      : `<p class="empty">No reviews yet — be the first.</p>`;
  } catch { $("#rlist").innerHTML = `<p class="empty">Reviews could not be loaded (offline?).</p>`; }
}

// every collection and every admin-added book, by category: the Library page and the home page (below the search bar)
function libraryGrid(added) {
  const groups = [...new Set([...GROUPS, ...added.map(b => b.grp)])];
  return groups.map(g => {
    const cs = M.collections.filter(c => c.group === g && !c.hidden), xs = added.filter(b => b.grp === g);
    if (!cs.length && !xs.length) return "";
    return `<h3 class="libh">${esc(g)}</h3><div class="lib">${cs.map(c => `<a class="libcard" href="#book=${c.key}"><b>${esc(c.name)}</b><span>${(c.end - c.start).toLocaleString("en-IN")} passages</span></a>`).join("")}
      ${xs.map(b => `<a class="libcard added" href="#xbook=${b.id}"><b>${esc(b.name)}</b><span>${b.npages.toLocaleString("en-IN")} passages · added</span></a>`).join("")}</div>`;
  }).join("");
}
async function libraryView() {
  document.title = "Library — Vāṇī Search";
  const added = await xbooks();
  view().innerHTML = `<h2 class="page">📚 Library</h2><p class="status">Every book and collection with its full index.</p>${libraryGrid(added)}`;
}

function tocTree(sections) {
  // two levels where headings look like "Canto 1: … · CHAPTER ONE: …" or "Canto 1, Chapter 2"
  const split = h => { const m = h.match(/^(.*?)\s·\s(.*)$/) || h.match(/^(Canto \d+),\s*(Chapter .*)$/); return m ? [m[1], m[2]] : [null, h]; };
  const tops = [];
  for (const [h, items] of sections) {
    const [top, sub] = split(h);
    let t = tops[tops.length - 1];
    if (!t || t.top !== top) { t = { top, subs: [] }; tops.push(t); }
    t.subs.push([sub, items]);
  }
  const sub = ([s, items], open) => `<details class="toc-ch"${open ? " open" : ""}><summary>${esc(s || "Contents")} <span class="n">${items.length}</span></summary><div class="toc-items">${items.map(([id, l]) => `<a href="#d=${id}">${esc(l)}</a>`).join("")}</div></details>`;
  return tops.map(t => t.top ? `<details class="toc-top"><summary>${esc(t.top)} <span class="n">${t.subs.length} chapters</span></summary>${t.subs.map(s => sub(s)).join("")}</details>`
    : t.subs.map(s => sub(s, sections.length === 1)).join("")).join("");
}
async function bookView(key, mode, openTopic) {
  const c = M.collections.find(x => x.key === key);
  if (!c) return (view().innerHTML = `<p class="empty">Book not found.</p>`);
  document.title = `${c.name} — Vāṇī Search`;
  view().innerHTML = `<p class="status"><span class="spin"></span> Loading index…</p>`;
  const t = await get(`toc/${key}.json`);
  view().innerHTML = `<article class="reader"><div class="crumbs"><a class="back" href="#library">← Library</a><span class="badge">${esc(c.group)}</span></div>
    <h1>${esc(c.name)}</h1><div class="sub">${(c.end - c.start).toLocaleString("en-IN")} passages</div>
    ${key === "vr" ? `<div class="pdfrow">${["Bāla", "Ayodhyā", "Araṇya", "Kiṣkindhā", "Sundara", "Yuddha"].map((k, i) =>
      `<div class="pdfk"><b>${k} Kāṇḍa</b><a class="btn small" href="pdf.html?file=ramayana-${i + 1}.pdf&t=${encodeURIComponent(k + " Kāṇḍa")}">📄 Read PDF</a><a class="btn small" href="pdf/ramayana-${i + 1}.pdf" download>⤓ Download</a></div>`).join("")}</div>` : ""}
    <form class="inbook" id="inbook"><input type="search" placeholder="Search in this book…" aria-label="Search in this book"><button class="btn primary">Search</button>
    <button type="button" class="btn" id="expand">Open all</button></form>
    ${key === "letters" ? `<div class="tabs2 lettabs" role="tablist"><a class="btn${mode === "topic" ? "" : " primary"}" role="tab" href="#book=letters">📅 Year-wise</a><a class="btn${mode === "topic" ? " primary" : ""}" role="tab" href="#book=letters&view=topic">🏷 Topic-wise</a></div>` : ""}
    <div class="toc" id="lbody">${(key === "letters" && mode === "topic") || ["cm", "katha", "pune"].includes(key) ? "" : tocTree(t.sections)}</div></article>`;
  if (key === "letters" && mode === "topic") { $("#expand").hidden = true; await paintTopics($("#lbody"), openTopic); }
  if (key === "cm") await paintCm($("#lbody"));
  if (key === "katha" || key === "pune") await paintArticles($("#lbody"), key);
  $("#inbook").onsubmit = e => { e.preventDefault(); const v = e.target.querySelector("input").value.trim(); if (v) { state.colls = new Set([key]); state.group = "All"; writeHash({ q: v }); } };
  $("#expand").onclick = e => { const open = e.target.textContent === "Open all"; view().querySelectorAll("details").forEach(d => (d.open = open)); e.target.textContent = open ? "Close all" : "Open all"; };
}
async function xbookView(id) {
  view().innerHTML = `<p class="status"><span class="spin"></span> Loading contents…</p>`;
  const r = await (await fetch(`/api/xbook/${+id}`)).json();
  if (!r.book) return (view().innerHTML = `<p class="empty">Book not found.</p>`);
  const b = r.book;
  document.title = `${b.name} — Vāṇī Search`;
  let toc = "";
  if (r.toc?.length) {
    toc = `<div class="toc-list">${r.toc.map(e => {
      const pn = `<span class="pn">${e.label ? "p. " + esc(e.label) : "PDF p. " + e.pdfpage}${e.label && String(e.label) !== String(e.pdfpage) ? ` · PDF ${e.pdfpage}` : ""}</span>`;
      return e.page_id ? `<a class="toc-row" style="padding-left:${6 + e.lvl * 16}px" href="#x=${e.page_id}">${esc(e.title)} ${pn}</a>` : `<span class="toc-row" style="padding-left:${6 + e.lvl * 16}px">${esc(e.title)} ${pn}</span>`;
    }).join("")}</div>`;
  } else {
    // no contents index yet (book added earlier): chapters from the stored headings, else blocks of 50 pages
    const secs = [];
    for (const pg of r.pages) {
      const h = pg.h || `Pages ${Math.floor((pg.page - 1) / 50) * 50 + 1}–${Math.floor((pg.page - 1) / 50) * 50 + 50}`;
      if (!secs.length || secs[secs.length - 1][0] !== h) secs.push([h, []]);
      secs[secs.length - 1][1].push(pg);
    }
    toc = `<div class="toc">${secs.map(([h, ps]) => `<details class="toc-ch"${secs.length === 1 ? " open" : ""}><summary>${esc(h)} <span class="n">${ps.length}</span></summary><div class="toc-items">${ps.map(p => `<a href="#x=${p.id}">${esc(plabel(p))}</a>`).join("")}</div></details>`).join("")}</div>
      <p class="when">This book has no contents index yet. An administrator can build it in ⚙ Admin → Books → Review / edit.</p>`;
  }
  const tags = [...new Set((r.tags || []).flatMap(t => t.tags.split(", ")))].slice(0, 120);
  view().innerHTML = `<article class="reader"><div class="crumbs"><a class="back" href="#library">← Library</a><span class="badge">${esc(b.grp)} · added</span></div>
    <h1>${esc(b.name)}</h1><div class="sub">${esc(b.author || "")} · ${b.npages.toLocaleString("en-IN")} passages${r.toc?.length ? ` · contents from ${esc(b.toc_src || "the book")}` : ""}</div>
    ${b.src ? `<div class="source"><a class="btn primary" href="${esc(b.src)}">Open original ↗</a></div>` : ""}
    <h2>Contents</h2>${toc}
    ${tags.length ? `<h2>Tags</h2><div class="tags">${tags.map(t => `<a class="chip tag" href="#q=${encodeURIComponent(t)}">${esc(t)}</a>`).join("")}</div>` : ""}</article>`;
}
async function xpageView(id, q) {
  view().innerHTML = `<p class="status"><span class="spin"></span> Opening…</p>`;
  const r = await (await fetch(`/api/xpage/${+id}`)).json();
  if (!r.page) return (view().innerHTML = `<p class="empty">Page not found.</p>`);
  const p = r.page;
  const res = q ? await search(q) : null;
  const isHit = res ? makeMatcher(res.groups) : null;
  document.title = `${p.name} ${plabel(p)} — Vāṇī Search`;
  const qs = q ? "&q=" + encodeURIComponent(q) : "";
  view().innerHTML = `<article class="reader" style="--fs:${store.get("fs", 1)}"><div class="crumbs"><button class="back" id="back">← Back</button><span class="badge">${esc(p.grp)} · added</span></div>
    <h1>${esc(p.name)}</h1><div class="sub">${[p.h, plabel(p), p.author].filter(Boolean).map(esc).join(" · ")}${p.conf != null && p.conf < 75 ? ` · <span class="badge">OCR ${Math.round(p.conf)}% — text may have errors</span>` : ""}</div>
    ${p.ptag ? `<div class="tags">${tagChips(p.ptag)}</div>` : ""}
    <div class="source">${p.src ? `<a class="btn primary" href="${esc(p.src)}">Open original ↗</a>` : ""}<a class="btn" href="#xbook=${p.book}">Book index</a><button class="btn" id="xsave" aria-pressed="${isBookmarked("#x=" + p.id)}">${isBookmarked("#x=" + p.id) ? "🔖 Bookmarked" : "🔖 Bookmark"}</button></div>
    <div class="body">${paras(p.text, isHit, false, true)}</div>
    <div class="pn">${r.prev ? `<a class="btn" href="#x=${r.prev.id}${qs}">← ${esc(plabel(r.prev))}</a>` : "<span></span>"}${r.next ? `<a class="btn" href="#x=${r.next.id}${qs}">${esc(plabel(r.next))} →</a>` : ""}</div></article>`;
  window.scrollTo(0, 0);
  $("#back").onclick = () => (history.length > 1 ? history.back() : writeHash({}));
  trackLocation({ h: "#x=" + p.id, t: p.name + " " + plabel(p), b: p.name, s: [p.h, p.author].filter(Boolean).join(" · ") });
  $("#xsave").onclick = () => bookmarkHere();
}

// ---------------------------------------------------------------- Letters by topic (Year-wise | Topic-wise)
// built-in topics (data/letter-topics.json) with the administrators' edits (D1) laid over them
let LT = null;
const resetLetterTopics = () => { LT = null; };
async function letterTopics() {
  if (LT) return LT;
  LT = (async () => {
    const base = await get("letter-topics.json");
    let ov = { edits: {}, custom: [] };
    try { ov = await (await fetch("/api/letter-topics")).json(); } catch {}
    const byDoc = new Map();
    for (const [k, ids] of Object.entries(base.ids)) for (const id of ids) { if (!byDoc.has(id)) byDoc.set(id, []); byDoc.get(id).push(k); }
    for (const [doc, keys] of Object.entries(ov.edits || {})) byDoc.set(+doc, keys);
    const titles = new Map(base.topics.map(t => [t.key, t.title]));
    for (const c of ov.custom || []) titles.set(c.key, c.title);
    const ids = new Map([...titles.keys()].map(k => [k, []]));
    for (const [doc, keys] of [...byDoc].sort((a, b) => a[0] - b[0])) for (const k of keys) if (ids.has(k)) ids.get(k).push(doc);
    const order = [...base.topics.map(t => t.key), ...(ov.custom || []).map(c => c.key)];
    const topics = order.map(k => ({ key: k, title: titles.get(k), count: ids.get(k).length, custom: k.startsWith("c-") })).filter(t => t.count || t.custom)
      .sort((a, b) => (a.key === "miscellaneous-personal") - (b.key === "miscellaneous-personal") || b.count - a.count);
    return { topics, ids, byDoc, titles, weak: new Set(base.weak), nLetters: base.n, edited: new Set(Object.keys(ov.edits || {}).map(Number)) };
  })();
  LT.catch(() => { LT = null; });
  return LT;
}
const letterWhen = m => [m[3], m[4]].filter(Boolean).join(" · ");
async function paintTopics(el, openKey) {
  el.innerHTML = `<p class="status"><span class="spin"></span> Loading topics…</p>`;
  const lt = await letterTopics();
  el.innerHTML = `<div class="inbook"><input type="search" id="tfilter" placeholder="Filter topics…" aria-label="Filter topics"></div>
    <p class="when">${lt.nLetters.toLocaleString("en-IN")} letters in ${lt.topics.length} topics. A letter can appear under several topics — it is the same letter and opens the same page.</p>
    <div id="tlist">${lt.topics.map(t => `<details class="toc-ch" data-t="${esc(t.key)}"${t.key === openKey ? " open" : ""}><summary>${esc(t.title)} <span class="n">${t.count.toLocaleString("en-IN")}</span></summary><div class="toc-items tletters"></div></details>`).join("")}</div>`;
  const fill = async (d, from = 0) => {
    const box = d.querySelector(".tletters"), ids = lt.ids.get(d.dataset.t) || [], slice = ids.slice(from, from + 80);
    d.querySelector(".more-t")?.remove();
    const ms = await Promise.all(slice.map(meta));
    box.insertAdjacentHTML("beforeend", slice.map((id, i) => `<a class="tl" href="#d=${id}"><span>${esc(ms[i][1])}</span><span class="pn">${esc(letterWhen(ms[i]))}</span></a>`).join(""));
    if (from + 80 < ids.length) { box.insertAdjacentHTML("beforeend", `<button type="button" class="btn small more-t">Show ${Math.min(80, ids.length - from - 80)} more of ${(ids.length - from - 80).toLocaleString("en-IN")}</button>`); box.querySelector(".more-t").onclick = () => fill(d, from + 80); }
    if (!ids.length) box.innerHTML = `<span class="when">No letters yet.</span>`;
  };
  el.querySelectorAll("details").forEach(d => { d.addEventListener("toggle", () => { if (d.open && !d.dataset.done) { d.dataset.done = 1; fill(d); } }); if (d.open) { d.dataset.done = 1; fill(d); } });
  $("#tfilter").oninput = e => { const f = foldStr(e.target.value); el.querySelectorAll("details").forEach(d => { d.hidden = !!f && !foldStr(d.querySelector("summary").innerText).includes(f); }); };
  if (openKey) el.querySelector(`details[data-t="${CSS.escape(openKey)}"]`)?.scrollIntoView({ block: "start" });
}
// administrators: choose the topics of one letter
async function editLetterTopics(id, title, done) {
  const lt = await letterTopics(), cur = new Set(lt.byDoc.get(id) || []);
  const m = document.createElement("div"); m.className = "modal";
  m.innerHTML = `<div class="modal-in" style="max-width:560px;width:95%"><h3>🏷 Topics of this letter</h3><p class="when">${esc(title || "")}</p>
    <div class="topic-pick">${lt.topics.map(t => `<label><input type="checkbox" value="${esc(t.key)}"${cur.has(t.key) ? " checked" : ""}> ${esc(t.title)} <span class="n">${t.count}</span></label>`).join("")}</div>
    <p class="row3"><input id="nt-new" maxlength="60" placeholder="New topic name"><button class="btn small" id="nt-add">➕ Add topic</button></p>
    <p><button class="btn primary" data-s>Save</button> <button class="btn" data-r title="Forget the edit and use the built-in topics">Use built-in topics</button> <button class="btn" data-c>Cancel</button> <span class="when" id="nt-msg"></span></p></div>`;
  document.body.appendChild(m);
  m.querySelector("[data-c]").onclick = () => m.remove();
  m.querySelector("#nt-add").onclick = async () => {
    const title2 = m.querySelector("#nt-new").value.trim(); if (!title2) return;
    try { const r = await api("/api/admin/letter-topics/topic", { title: title2 }); const lab = document.createElement("label"); lab.innerHTML = `<input type="checkbox" value="${esc(r.key)}" checked> ${esc(r.title)}`; m.querySelector(".topic-pick").prepend(lab); m.querySelector("#nt-new").value = ""; } catch (e) { m.querySelector("#nt-msg").textContent = e.message; }
  };
  m.querySelector("[data-s]").onclick = async () => {
    try { await api("/api/admin/letter-topics/set", { doc: id, topics: [...m.querySelectorAll(".topic-pick input:checked")].map(i => i.value) }); resetLetterTopics(); m.remove(); toast("Topics saved"); done?.(); } catch (e) { m.querySelector("#nt-msg").textContent = e.message; }
  };
  m.querySelector("[data-r]").onclick = async () => { try { await api("/api/admin/letter-topics/reset", { doc: id }); resetLetterTopics(); m.remove(); toast("Back to built-in topics"); done?.(); } catch (e) { m.querySelector("#nt-msg").textContent = e.message; } };
}
async function adminLetterTopics(out) {
  const lt = await letterTopics(), weak = [...lt.weak].filter(id => !lt.edited.has(id));
  out.innerHTML = `<p class="when">Every letter has at least one topic, taken from the Śikṣāmṛta and Vaniquotes topic lists and checked against the letter's own text (an automatic check, not a human one). Letters whose topic rests on a reference alone are listed first — please read and correct them. Edits show on the site at once and are kept when the site is rebuilt.</p>
    <p class="row3"><input id="lt-find" placeholder="Find a letter: recipient name or date (e.g. Jadurani, 1970-07)"><button class="btn" id="lt-go">Find</button></p>
    <h4 id="lt-h">To review first <span class="n">${weak.length}</span></h4><ul class="results" id="lt-list"></ul><div id="lt-more"></div>`;
  let shown = 0, list = weak;
  const paint = async (reset) => {
    if (reset) { $("#lt-list").innerHTML = ""; shown = 0; }
    const sl = list.slice(shown, shown + 25), ms = await Promise.all(sl.map(meta));
    $("#lt-list").insertAdjacentHTML("beforeend", sl.map((id, i) => `<li class="card" data-lid="${id}"><div class="head"><h3><a href="#d=${id}">${esc(ms[i][1])}</a></h3><span class="when">${esc(letterWhen(ms[i]))}</span></div>
      <div class="tags" style="display:flex;flex-wrap:wrap;gap:6px">${(lt.byDoc.get(id) || []).map(k => `<span class="chip">${esc(lt.titles.get(k) || k)}</span>`).join("") || `<span class="when">no topic</span>`}</div>
      <p><button class="btn small" data-le="${id}" data-lt="${esc(ms[i][1])}">Edit topics</button>${lt.edited.has(id) ? ` <span class="when">edited</span>` : ""}</p></li>`).join(""));
    shown += sl.length;
    $("#lt-more").innerHTML = shown < list.length ? `<button class="btn" id="lt-m">Show more (${list.length - shown})</button>` : "";
    if ($("#lt-m")) $("#lt-m").onclick = () => paint();
  };
  out.onclick = e => { const b = e.target.closest("[data-le]"); if (b) editLetterTopics(+b.dataset.le, b.dataset.lt, () => adminLetterTopics(out)); };
  $("#lt-go").onclick = async () => {
    const f = foldStr($("#lt-find").value.trim()); if (!f) { list = weak; $("#lt-h").innerHTML = `To review first <span class="n">${weak.length}</span>`; return paint(true); }
    const lc = M.collections.find(c => c.key === "letters"), ids = [];
    for (let k = Math.floor(lc.start / M.meta); k <= Math.floor((lc.end - 1) / M.meta); k++) { const sh = await get(`meta/${k}.json`); sh.forEach((m, j) => { const id = k * M.meta + j; if (id >= lc.start && id < lc.end && foldStr(m[1] + " " + (m[3] || "")).includes(f)) ids.push(id); }); }
    list = ids; $("#lt-h").innerHTML = `Found <span class="n">${ids.length}</span>`; paint(true);
  };
  $("#lt-find").onkeydown = e => { if (e.key === "Enter") { e.preventDefault(); $("#lt-go").click(); } };
  paint(true);
}

// ---------------------------------------------------------------- Caitanya biographies: Read Related Pastimes, Caitanya-maṅgala subtopics
// data/pastimes.json (made by build/pastimes_resolve.py from the supplied comparison table): each row connects the passages of the four
// biographies that tell the same pastime. Every link was checked against the passages that are in the site; a reference whose verse is
// not there is linked at chapter level and says so.
let PAST = null;
const pastimes = () => (PAST ||= get("pastimes.json").catch(() => null));
const KIND_TIP = { Related: "a different or only partly overlapping account", Summary: "a recap or brief overview", Mention: "a passing reference, without the full episode" };
async function relatedHtml(id, c) {
  if (!["cc", "cb", "ck", "cm"].includes(c.key)) return "";
  const P = await pastimes();
  const rows = P && P.by[id];
  if (!rows) return "";
  const bars = [];
  for (const ei of rows) {
    const e = P.entries[ei];
    for (const b of ["cb", "ck", "cm", "cc"]) {
      if (b === c.key) continue;
      for (const r of e.refs[b] || []) {
        if (r.doc == null) continue;
        bars.push(`<a class="rel-bar rb-${b}" href="#d=${r.doc}" data-rel="${e.id}">
          <span class="rb-top">${r.kind ? `<span class="rb-kind" title="${esc(KIND_TIP[r.kind] || "")}">${esc(r.kind)}</span>` : ""}<span class="rb-main">Read this pastime in <b>${esc(P.names[b])}</b> → ${esc(r.label)}</span></span>
          <span class="rb-title">${esc(e.id)} · ${esc(e.title)}</span>
          ${r.shift ? `<span class="rb-note">verse ${esc(String(r.shift))} of this reference is not in the text of this edition: the link opens at the first verse of the range that is</span>` : ""}
          ${r.level === "chapter" ? `<span class="rb-note">chapter-level link: the verses of this reference could not be matched, so it opens the start of the chapter</span>` : ""}
          ${e.note ? `<span class="rb-note">${esc(e.note)}</span>` : ""}
          ${r.alts && r.alts.length ? `<span class="rb-alts">also: ${r.alts.map(a => `<span class="rb-alt" data-href="#d=${a.doc}">${esc(a.label)}</span>`).join(" ")}</span>` : ""}
        </a>`);
      }
    }
  }
  if (!bars.length) return "";
  const show = 8;
  return `<details class="rel-collapse"><summary>Read Related Pastimes <span class="n">${bars.length}</span></summary>
    <p class="when">The same pastime in the other Caitanya biographies, for the part you are reading. “Related”, “Summary” and “Mention” tell how closely they match.</p>
    <div class="related">${bars.slice(0, show).join("")}${bars.length > show ? `<details class="rel-more"><summary>Show ${bars.length - show} more</summary>${bars.slice(show).join("")}</details>` : ""}</div></details>`;
}
// Caitanya-maṅgala: Khaṇḍa → chapter → subtopic (data/cm-structure.json); one passage per PDF page of its 245-page PDF
let CMS = null;
const cmStructure = () => (CMS ||= get("cm-structure.json").then(S => {
  S.chap = new Map(); S.khanda = new Map();
  for (const k of S.khandas) for (const ch of k.chapters) { S.chap.set(ch.key, { ch, k }); S.khanda.set(ch.key, k); }
  return S;
}));
const cmDoc = p => M.collections.find(x => x.key === "cm").start + p - 1;
async function paintCm(el) {
  const S = await cmStructure();
  el.className = "toc cm-toc";
  el.innerHTML = `<p class="when">Khaṇḍa → chapter → subtopic. Each link opens the page of the 245-page PDF where it begins; the page shows the subtopic in a bar above the text.</p>` +
    S.khandas.map(k => `<details class="toc-top"><summary>${esc(k.name)} <span class="n">${k.chapters.length} chapters</span></summary>
      ${k.chapters.map(ch => `<details class="toc-ch"><summary><a class="cm-go" href="#d=${cmDoc(ch.start)}">${ch.no}. ${esc(ch.title)}</a> <span class="n">p. ${ch.start}</span></summary><div class="toc-items cm-subs">
        ${ch.subtopics.map(t => `<a class="cm-sub" href="#d=${cmDoc(t.start)}&sub=${ch.key}.${t.no}"><span>${t.no}. ${esc(t.title)}</span><span class="pn">p. ${t.start}${t.end !== t.start ? "–" + t.end : ""}</span></a>`).join("")}</div></details>`).join("")}</details>`).join("");
}
// the text of one page with the subtopic bars: those that continue from the previous page first, then each new subtopic where it begins
function cmParas(d, S, isHit, hot) {
  const act = S.pages[d.pg] || [], text = d.b || "", ps = text.split(/\n{2,}/);
  const starts = []; let off = 0; for (const x of ps) { starts.push(off); off += x.length + 2; }
  const gap = (S.gaps || []).find(g => String(g.page) === String(d.pg));
  const bar = a => {                                              // a subtopic is shown ONCE, as a bold heading where it begins; a continuing one shows nothing
    if (a.from_prev) return "";
    const { ch } = S.chap.get(a.ch) || {}, t = ch && ch.subtopics.find(x => x.no === a.sub);
    if (!t) return "";
    const key = `${a.ch}.${a.sub}`;
    return `<h3 class="pb-sec${hot === key ? " hot" : ""}" id="sb-${key}">${t.no}. ${esc(t.title)}</h3>`;
  };
  const at = new Map();                                              // paragraph index -> bars drawn before it, in reading order
  for (const a of act) {
    let i = 0;
    if (a.from_pos) { i = ps.findIndex((x, j) => starts[j] + x.length >= a.from_pos); if (i < 0) i = 0; }
    if (!at.has(i)) at.set(i, []);
    at.get(i).push(bar(a));
  }
  let out = gap ? `<div class="sub-gap">⚠ Source gap on this page: ${esc(gap.note)}</div>` : "";
  ps.forEach((x, j) => { out += (at.get(j) || []).join("") + paras(x, isHit, false, true); });
  return out || paras(text, isHit, false, true);
}

// ---------------------------------------------------------------- Articles: Kathāmṛta Bindu and Pune Stories (one passage per PDF page)
// direct navigation: "Katha pg 25", "Katha issue 10", "Story pg 25", "Story 5" (see navcmd.js). The command is resolved here against the collection's
// own data (page counts, the PDF's issue index, the PDF's story numbers), never by assumption, then replaced by the page's own link.
const ARTICLE_NAMES = { katha: "Kathamrta Bindu", pune: "Pune Stories" };
async function navigateCommand(nav) {
  const name = ARTICLE_NAMES[nav.coll], c = M.collections.find(x => x.key === nav.coll);
  const fail = msg => { view().innerHTML = `<p class="status">${esc(name)}</p><p class="empty">${esc(msg)}</p>`; renderGroups(); };
  if (!c) return fail(`${name} is not available on this site.`);
  const total = c.end - c.start;
  let page;
  if (nav.type === "page") {
    if (nav.n < 1 || nav.n > total) return fail(`${name} contains pages 1–${total}. Page ${nav.n} was not found.`);
    page = nav.n;
  } else if (nav.type === "issue") {
    const S = await get("katha-structure.json"), it = S.issues.find(i => i.no === nav.n);
    if (!it) return fail(`Kathamrta Bindu Issue ${nav.n} was not found. Issues ${S.issues[0].no}–${S.issues[S.issues.length - 1].no} are available.`);
    page = it.start;
  } else {
    const S = await get("pune-structure.json"), st = S.stories.find(x => x[0] === nav.n);
    if (!st) return fail(`Pune Stories story ${nav.n} was not found. Stories 1–${S.stories.length} are available.`);
    page = st[2];
  }
  history.replaceState(null, "", "#d=" + (c.start + page - 1));       // the command becomes the page's own link: back, forward and sharing work
  return route();
}
// "CM khanda.chapter.section" (CM 2.1.3 = Ādi-khaṇḍa, chapter 1, section 3). Khaṇḍa numbers follow the book's own order (1 Sūtra, 2 Ādi, 3 Madhya, 4 Śeṣa).
// "CM 52" (one number) stays the PDF-page shortcut. Anything else that starts with CM and numbers gets a message about the expected format.
function parseCmRef(q) {
  const m = foldStr(q).match(/^\s*(?:cm|c\.\s*m\.?|caitanya[- ]?mangala|chaitanya[- ]?mangala)\s*\.?\s*([0-9][0-9.\s]*)\s*$/i);
  if (!m) return null;
  const t = m[1].trim();
  if (/^\d+$/.test(t)) return null;
  const mm = t.match(/^(\d+)\s*\.\s*(\d+)(?:\s*\.\s*(\d+))?$/);
  return mm ? { k: +mm[1], c: +mm[2], s: mm[3] == null ? null : +mm[3] } : { bad: t };
}
async function navigateCm(r) {
  const fail = msg => { view().innerHTML = `<p class="status">Caitanya-maṅgala</p><p class="empty">${esc(msg)}<br><small>Expected format: <code>CM khanda.chapter.section</code>, for example <code>CM 2.1.3</code> (Ādi-khaṇḍa, chapter 1, section 3). <code>CM 52</code> opens page 52 of the PDF.</small></p>`; renderGroups(); };
  if (r.bad) return fail(`“CM ${r.bad}” is not a valid reference.`);
  const S = await cmStructure(), k = S.khandas.find(x => x.no === r.k);
  if (!k) return fail(`Khaṇḍa ${r.k} does not exist. Valid khaṇḍas: ${S.khandas.map(x => `${x.no} = ${x.name}`).join(", ")}.`);
  const ch = k.chapters.find(x => x.no === r.c);
  if (!ch) return fail(`${k.name} has chapters 1–${k.chapters.length}; chapter ${r.c} was not found.`);
  let t = null;
  if (r.s != null) { t = ch.subtopics.find(x => x.no === r.s); if (!t) return fail(`${k.name}, chapter ${ch.no} has sections 1–${ch.subtopics.length}; section ${r.s} was not found.`); }
  history.replaceState(null, "", `#d=${cmDoc((t || ch).start)}` + (t ? `&sub=${ch.key}.${t.no}` : ""));
  return route();
}
// titles first: exact title, then title containing the words, then all the words in the title; the full-text matches follow as usual
let ATITLES = null;
async function titleBlock(q) {
  const toks = foldStr(q).split(/[^a-z0-9]+/).filter(Boolean);
  if (!toks.length || toks.length > 8) return "";
  const T = await (ATITLES ||= get("article-titles.json").catch(() => ({})));
  const phrase = toks.join(" "), seen = new Map();
  for (const [key, coll] of Object.entries(T)) for (const [no, title, page] of coll.items) {
    const tt = foldStr(title).split(/[^a-z0-9]+/).filter(Boolean), s2 = tt.join(" ");
    let sc = 0;
    if (s2 === phrase) sc = 100;
    else if ((" " + s2 + " ").includes(" " + phrase + " ")) sc = s2.startsWith(phrase + " ") ? 80 : 70;
    else if (toks.every(w => tt.some(x => x === w || (w.length >= 3 && x.startsWith(w))))) sc = 40;
    if (!sc) continue;
    const k = key + "|" + s2, prev = seen.get(k);
    if (prev) prev.more++; else seen.set(k, { key, no, title, page, sc, start: coll.start, more: 0 });
  }
  const hits = [...seen.values()].sort((a, b) => b.sc - a.sc || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0) || a.page - b.page).slice(0, 12);
  if (!hits.length) return "";
  return `<div class="topics titles"><div class="lbl">Titles that match · ${hits.length}${seen.size > 12 ? "+" : ""}</div><ul class="results">${hits.map(x =>
    `<li class="card"><div class="head"><span class="badge">${esc(ARTICLE_NAMES[x.key])}</span><h3><a href="#d=${x.start + x.page - 1}">${hl(x.title, w => toks.includes(foldStr(w)), true)}</a></h3>
     <span class="when">${x.key === "katha" ? "Issue " + String(x.no).padStart(3, "0") : "Story " + String(x.no).padStart(4, "0")} · p. ${x.page}${x.more ? ` · also in ${x.more} more` : ""}</span></div></li>`).join("")}</ul></div>`;
}
async function paintArticles(el, key) {
  el.className = "toc articles-toc";
  const c = M.collections.find(x => x.key === key), id = p => c.start + p - 1;
  if (key === "katha") {
    const S = await get("katha-structure.json"), groups = [];
    for (let i = 0; i < S.issues.length; i += 50) groups.push(S.issues.slice(i, i + 50));
    const last = S.issues[S.issues.length - 1].no, nArt = S.issues.reduce((a, i) => a + i.articles.length, 0);
    el.innerHTML = `<form class="inbook" id="issue-go"><input type="number" min="1" max="${last}" placeholder="Go to issue number (1–${last})…" aria-label="Issue number"><button class="btn primary">Open issue</button></form>
      <p class="when">${S.issues.length} issues · ${nArt.toLocaleString("en-IN")} article headings, as listed in the PDF’s own index. Page numbers are pages of the combined PDF. Tip: type <b>Katha issue 10</b> or <b>Katha pg 25</b> in the search box. † = an additional printed heading.</p>` +
      groups.map(g => `<details class="toc-top"><summary>Issues ${g[0].no}–${g[g.length - 1].no} <span class="n">${g.length}</span></summary>${g.map(i =>
        `<details class="toc-ch"><summary><a class="cm-go" href="#d=${id(i.start)}">Issue ${String(i.no).padStart(3, "0")}</a> · ${esc(i.date)} <span class="n">pp. ${i.start}–${i.end}</span></summary><div class="toc-items cm-subs">${i.articles.map(a =>
          `<a class="cm-sub" href="#d=${id(a[1])}"><span>${esc(a[0])}${a[2] ? " †" : ""}</span><span class="pn">p. ${a[1]}</span></a>`).join("")}</div></details>`).join("")}</details>`).join("");
    $("#issue-go").onsubmit = e => { e.preventDefault(); const n = +e.target.querySelector("input").value, it = S.issues.find(i => i.no === n); if (it) location.hash = "d=" + id(it.start); else toast(`Issue ${n} was not found.`); };
  } else {
    const S = await get("pune-structure.json"), groups = [];
    for (let i = 0; i < S.stories.length; i += 100) groups.push(S.stories.slice(i, i + 100));
    el.innerHTML = `<div class="inbook"><input type="search" id="story-filter" placeholder="Filter the story titles…" aria-label="Filter the story titles"></div>
      <p class="when">${S.stories.length.toLocaleString("en-IN")} stories, titles and page numbers as in the PDF’s own index. Tip: type <b>Story pg 25</b> or <b>Story 5</b> in the search box.</p><div id="story-list">` +
      groups.map(g => `<details class="toc-top"><summary>Stories ${g[0][0]}–${g[g.length - 1][0]} <span class="n">${g.length}</span></summary><div class="toc-items cm-subs">${g.map(x =>
        `<a class="cm-sub" href="#d=${id(x[2])}"><span>${String(x[0]).padStart(4, "0")}. ${esc(x[1])}</span><span class="pn">p. ${x[2]}</span></a>`).join("")}</div></details>`).join("") + `</div>`;
    $("#story-filter").oninput = e => {
      const f = foldStr(e.target.value).trim();
      el.querySelectorAll("#story-list details").forEach(d => { let any = false; d.querySelectorAll("a.cm-sub").forEach(a => { const on = !f || foldStr(a.textContent).includes(f); a.hidden = !on; any ||= on; }); d.hidden = !any; d.open = !!f && any; });
    };
  }
}

function aboutView() {
  document.title = "How it works — Vāṇī Search";
  view().innerHTML = `<article class="reader"><h1>How Vāṇī Search works</h1>
    <h2>Searching</h2><div class="body">
    <p>Every word of every passage is in an index, like the index at the back of a book. Results are ranked by how often and where the word appears: AI topic tags and the translation count most, then the title, summary, verse and purport.</p>
    <p><b>Any spelling works:</b> Krishna, Kṛṣṇa and krsna are the same. You can type in Devanagari (क्रोध → krodha).</p>
    <p><b>Related words</b> come from the books' own word-for-word meanings: lust ↔ kāma, anger ↔ krodha, soul ↔ ātmā. Tap a word chip to remove it.</p>
    <p><b>Topic tags</b> were made by AI for each passage. Tap a tag to list every passage carrying it.</p>
    <p><b>Ślokas:</b> type part of a verse in any form — <i>karmaṇy evādhikāras te</i>, <i>karmany evadhikaraste</i> or <i>कर्मण्येवाधिकारस्ते</i>.</p>
    <p><b>Verses:</b> type BG 2.13, SB 1.2.6 or CC Madhya 20.108 to open a verse and the lectures given on it.</p>
    <p><b>Several words:</b> words typed side by side must <i>all</i> be in the passage (AND). If no passage has all of them, passages with some of them are shown, with a note.</p>
    <p><b>Exact words</b> (switch under the search bar): only the word as you typed it — capital letters and accents do not matter, so <i>mustim</i> finds <i>muṣṭiṁ</i> — with no spelling variants and no related words. Without the switch, a Sanskrit word also finds its close forms (<i>musti</i>) and its English meaning (<i>fist</i>), but not a much commoner English word it merely begins with (<i>must</i>).</p>
    <p><b>Order of results:</b> by default in book order — Bhagavad-gītā, then Śrīmad-Bhāgavatam canto by canto and chapter by chapter, and so on; lectures, conversations and letters by date. Choose “Best match” in the order menu for the strongest matches first. A question is ranked by best match unless you choose an order.</p>
    <p><b>Order of books:</b> Bhagavad-gītā first, then Śrīmad-Bhāgavatam, Caitanya-caritāmṛta, other books, lectures and conversations, letters and other scriptures.</p></div>
    <h2>Exact search (operators)</h2><div class="body">
    <p>Open <b>Advanced search</b> under the search bar, or type these straight into the search bar. Every condition is then applied exactly — no related words, synonyms or guessing are added.</p>
    <p><code>japa AND attention</code> (or <code>japa &amp; attention</code>) — both words in the same passage · <code>chanting OR japa</code> · <code>japa NOT maya</code> or <code>japa -maya</code> · <code>"holy name"</code> — the words next to each other, in this order · <code>devot*</code> — any word starting with “devot” · <code>NEAR(chanting attention, 10)</code> — the two words with at most 10 words between them · brackets for combinations: <code>(chanting OR japa) AND attention</code>. Write AND, OR and NOT in capital letters; words side by side then mean AND. The same rules apply to books added by the administrator.</p>
    <p>Spelling variants of one word (Krishna, Kṛṣṇa, krsna) and its forms (lust, lusts) count as the same word; very common words (the, of, …) are not searched on their own, but must be present inside a phrase. Checking a phrase or NEAR reads the passages themselves, so for very common words the best 600 candidates are checked first and a button offers to check all.</p></div>
    <h2>Questions and long sentences</h2><div class="body">
    <p>A long sentence or a question — for example <i>How can I remain engaged in Krishna’s service throughout the day?</i> — is searched differently: the meaningful words are picked out (none are dropped), the books’ related words and a curated list of devotional alternatives are added, and passages are ranked by how much of the whole question they cover, how close the important words are to each other, and whether words appear in the order you wrote them. This is <b>enhanced keyword matching, not semantic (meaning) search</b>, and it needs no AI service. Short searches work exactly as before. If you use AND, OR, NOT, quotation marks, brackets or NEAR, the question method is not used.</p></div>
    <h2>Letters by topic</h2><div class="body"><p>In the Library, open <b>Letters</b> and choose <b>Year-wise</b> or <b>Topic-wise</b>. Topics follow the Śikṣāmṛta and Vaniquotes topic lists; each letter was matched to topics by those lists and by its own text, automatically, so some assignments may need correction. A letter can be under several topics and always opens the same page.</p></div>
    <h2>Privacy</h2><div class="body"><p>Searches run on your own device; nothing you search is stored. Only reviews and 👍/👎 votes you choose to send are saved, without your IP address. Saved passages stay on your device.</p></div>
    <h2>Install</h2><div class="body"><p>On Android (Chrome): menu ⋮ → “Install app” / “Add to Home screen”. On iPhone (Safari): Share → “Add to Home Screen”. It then opens like an app, and passages you have opened work offline.</p></div>
    </article>`;
}

function renderGroups(counts) {
  $("#groups").innerHTML = ["All", ...GROUPS, ...EXTRA_GROUPS].map(g =>
    `<button type="button" role="checkbox" data-g="${esc(g)}" aria-checked="${!state.colls && (g === "All" ? state.group === "All" : !!groupSet()?.has(g))}">${esc(g)}${counts && counts[g] != null ? `<span class="n">${counts[g].toLocaleString("en-IN")}</span>` : ""}</button>`).join("");
  const en = enabledColls();
  let html = `<div class="selrow"><button type="button" class="btn small" data-sel="all">✓ Select all</button><button type="button" class="btn small" data-sel="none">✕ Clear all</button></div>`, last = "";
  for (const c of M.collections.filter(c => !c.hidden)) {
    if (c.group !== last) { html += `<h4>${esc(c.group)} <button type="button" class="linkbtn" data-sel="g:${esc(c.group)}">all</button> · <button type="button" class="linkbtn" data-sel="-g:${esc(c.group)}">none</button></h4>`; last = c.group; }
    html += `<label><input type="checkbox" data-c="${c.key}" ${en.has(c.key) ? "checked" : ""}> ${esc(c.name)} <span class="n">${(c.end - c.start).toLocaleString("en-IN")}</span></label>`;
  }
  $("#colls").innerHTML = html;
}

function card(id, m, isHit, ctx, byMeaning) {
  const c = M.collections[m[0]];
  const when = [m[3], m[4]].filter(Boolean).join(" · ");
  const tags = (m[6] || []).map(t => `<a class="chip tag ${isHit && t.split(/[^\p{L}\p{M}\p{N}]+/u).some(isHit) ? "hit" : ""}" href="#tag=${encodeURIComponent(t)}" onclick="event.stopPropagation()">${esc(t)}</a>`).join("");
  const title = m[2] && m[2] !== m[1] && !m[1].startsWith(m[2]) ? `${m[2]} — ${m[1]}` : m[1];
  return `<li class="card g-${GROUPS.indexOf(c.group)}" tabindex="0" data-id="${id}">
    <div class="head"><span class="badge">${esc(c.name)}</span>${byMeaning ? `<span class="badge mean" title="Found by meaning, not by the exact word">≈ by meaning</span>` : ""}<h3><a href="#d=${id}">${hl(title, isHit, true)}</a></h3>${when ? `<span class="when">${esc(when)}</span>` : ""}${m[7] ? `<span class="when">🔊 audio</span>` : ""}</div>
    <p>${hl(m[5], isHit)}</p>
    <div class="ctx" data-ctx="${id}">${(ctx || []).map(l => `<div>…${hl(l, isHit)}…</div>`).join("")}</div>
    <div class="foot-row">${tags ? `<div class="tags">${tags}</div>` : "<span></span>"}
      ${state.q && !state.tag ? `<span class="fb" data-fb="${id}"><button type="button" data-vote="1" title="Good result" aria-label="Good result">👍</button><button type="button" data-vote="-1" title="Not relevant" aria-label="Not relevant">👎</button></span>` : ""}</div></li>`;
}

async function showList(list, isHit, start, ul, vecOnly) {
  if (!ul.isConnected) return;
  const page = list.slice(start, start + PAGE);
  const metas = await Promise.all(page.map(h => meta(h[0])));
  if (!ul.isConnected) return;     // a newer search/page replaced this list meanwhile
  ul.insertAdjacentHTML("beforeend", page.map((h, i) => card(h[0], metas[i], isHit, null, vecOnly?.has(h[0]))).join(""));
  // add "in context" lines for results whose summary does not show the word
  if (isHit) {
    const need = page.filter((h, i) => !vecOnly?.has(h[0]) && !metas[i][5].split(/[^\p{L}\p{M}\p{N}]+/u).some(isHit));
    let k = 0;
    const worker = async () => {
      while (k < need.length) {
        const id = need[k++][0];
        const d = await doc(id);
        const el = ul.querySelector(`[data-ctx="${id}"]`);
        if (el) el.innerHTML = contextLines(d, isHit).map(l => `<div>…${hl(l, isHit)}…</div>`).join("");
      }
    };
    await Promise.all([worker(), worker(), worker()]);
  }
}

async function results() {
  await refsReady();
  const my = ++searchToken;
  const q = state.q;
  document.title = `${q} — Vāṇī Search`;
  view().innerHTML = `<p class="status"><span class="spin"></span> Searching…</p>`;
  const t0 = performance.now();
  // ordinary short query: the search as it always was. Operators (AND OR NOT "…" NEAR(…) prefix* ( )): strict. Long sentence / question: enhanced keyword retrieval.
  const mode = classify(q, state.adv);
  const runMain = () => mode === "strict" ? ENGINE.strict(q, { verifyLimit: state.fullFor === q ? Infinity : undefined })
    : mode === "long" ? ENGINE.long(q, { related: state.related, off: state.off }) : search(q);
  const [ref, res0, vec, sl] = await Promise.all([mode === "strict" ? null : refLookup(q), runMain(),
    state.meaning && mode !== "strict" && !REF_RE.test(foldStr(q)) ? semantic(q) : null,
    mode !== "strict" && looksSanskrit(q) && !REF_RE.test(foldStr(q)) ? shlokaSearch(q) : []]);
  if (mode === "strict" && res0?.error) { view().innerHTML = `<p class="status">Exact search</p><p class="empty">${esc(res0.error)}<br><small>Examples: <code>(chanting OR japa) AND attention</code> · <code>"holy name"</code> · <code>devot*</code> · <code>NEAR(chanting attention, 10)</code> · <code>japa -maya</code></small></p>`; renderGroups(); return; }
  let res = res0, vecOnly = new Set();
  if (vec) {
    const f = fuse(res ? res.hits : [], vec);
    vecOnly = f.vecOnly;
    res = { groups: res ? res.groups : [], hits: f.hits, tagHit: res?.tagHit, relaxed: res?.relaxed };
  }
  if (my !== searchToken) return;
  let html = "";
  if (ref) {
    // the verse in every collection that has it; the chosen filter's version first
    const en = enabledColls();
    const ids = ref.ids.filter(x => !collOf(x).hidden).sort((x, y) => en.has(collOf(y).key) - en.has(collOf(x).key));
    const ms = await Promise.all(ids.map(meta));
    html += `<div class="topics"><div class="lbl">This verse</div><ul class="results">${ids.map((id, i) => card(id, ms[i], null)).join("")}</ul>
      ${ref.lectures.length ? `<div class="lbl" style="margin-top:10px">Lectures on this verse</div><div class="row">${(await Promise.all(ref.lectures.map(meta))).map((lm, i) => `<a class="chip" href="#d=${ref.lectures[i]}">${esc(lm[3])} · ${esc(lm[4])}</a>`).join("")}</div>` : ""}</div>`;
    view().innerHTML = html; renderGroups(); return;
  }
  if (sl.length) {
    const en = enabledColls();
    const ids = sl.filter(id => en.has(collOf(id).key) && !collOf(id).hidden).slice(0, 8);
    const ds = await Promise.all(ids.map(doc));
    const ms = await Promise.all(ids.map(meta));
    if (my !== searchToken) return;
    if (ids.length) html += `<div class="topics shloka"><div class="lbl">Matching ślokas</div><ul class="results">${ids.map((id, i) =>
      `<li class="card" tabindex="0" data-id="${id}"><div class="head"><span class="badge">${esc(M.collections[ms[i][0]].name)}</span><h3><a href="#d=${id}">${esc(ds[i].r || ds[i].t)}</a></h3></div>
       <div class="sl">${bestLines(ds[i].tr, q).map(l => esc(l)).join("<br>")}</div>${ds[i].tl ? `<p>${esc(ds[i].tl.slice(0, 260))}${ds[i].tl.length > 260 ? "…" : ""}</p>` : ""}</li>`).join("")}</ul></div>`;
  }
  if (!res) { view().innerHTML = html + `<p class="empty">${state.meaning ? "Meaning search is not reachable right now; please try again." : "Type a word to search."}</p>`; return; }
  const { list, counts } = filterSort(res.hits);
  await sortList(list, mode === "long" && !state.sortSet ? "rel" : state.sort);     // a question is best answered by relevance unless the order was chosen
  if (my !== searchToken) return;
  renderGroups(counts);
  const isHit = makeMatcher(res.groups);
  const ms = Math.round(performance.now() - t0);

  // word chips: what was actually searched
  const chips = mode === "strict" ? "" : res.groups.map(g => {
    const extra = g.exp.filter(e => e.kind !== "word");
    const offs = [...state.off].filter(t => !g.exp.some(e => e.t === t));
    return `<div class="expand${extra.length > 6 ? " folded" : ""}"><span class="lbl"><b>${esc(g.word)}</b>${extra.length || offs.length ? " also:" : ""}</span>${extra.map(e =>
      `<button type="button" class="chip" data-off="${esc(e.t)}" title="${e.kind === "related" ? "related word (from word-for-word meanings)" : e.kind === "synonym" ? "curated devotional synonym" : "spelling / form variant"} · ${e.df ?? ""} passages · tap to remove">${e.kind === "related" || e.kind === "synonym" ? "≈ " : ""}${esc(e.t)} <span class="x">×</span></button>`).join("")}</div>`;
  }).join("");
  const offChips0 = state.off.size ? `<div class="expand"><span class="lbl">Turned off:</span>${[...state.off].map(t => `<button type="button" class="chip off" data-on="${esc(t)}">${esc(t)}</button>`).join("")}</div>` : "";

  const tagMap = new Map();
  for (const g of res.groups) for (const [t, c] of g.tags) if (!tagMap.has(t)) tagMap.set(t, c);
  const tagList = [...tagMap].sort((a, b) => b[1] - a[1]).slice(0, 18);
  const topics = tagList.length ? `<div class="topics"><div class="lbl">Topic tags</div><div class="row">${tagList.map(([t, c]) => `<a class="chip tag" href="#tag=${encodeURIComponent(t)}">${hl(t, isHit)} <span class="x">${c}</span></a>`).join("")}</div></div>` : "";

  const vecNote = state.meaning ? (vec ? ` · meaning search added ${vecOnly.size} passages` : " · meaning search unavailable right now") : "";
  const offChips = offChips0;
  const modeNote = mode === "strict" ? " · exact search: your AND / OR / NOT / phrase conditions are applied strictly"
    : mode === "long" ? " · question search: enhanced keyword matching (not semantic search) — keywords, related and devotional synonym words, closeness of words" : "";
  const notesHtml = (res.relaxed ? `<p class="when">ℹ No passage has all of these words, so passages with some of them are shown.</p>` : "") + (res.notes || []).map(n => `<p class="when">ℹ ${esc(n)}</p>`).join("")
    + (res.truncated && res.truncated > (res.checked || 0) ? `<p class="when">⚠ Phrase / NEAR check covered the best ${res.checked} of ${res.truncated.toLocaleString("en-IN")} candidates. <button type="button" class="btn small" id="fullcheck">Check all ${res.truncated.toLocaleString("en-IN")} (loads more data)</button></p>` : "");
  const tb = mode === "short" ? await titleBlock(q).catch(() => "") : "";
  html += `<p class="status">${list.length.toLocaleString("en-IN")} passages · ${ms} ms${vecNote}${modeNote}</p>${notesHtml}${tb}${chips}${offChips}${topics}`;
  const xh = await xsearchFor(res, mode, q);
  if (my !== searchToken) return;
  const htmlBeforeX = html;
  if (xh.length) html += `<div class="topics"><div class="lbl">In added books · ${xh.length}${xh.length >= 40 ? "+" : ""}</div><ul class="results">${xh.slice(0, 6).map(x =>
    `<li class="card" data-x="${x.id}"><div class="head"><span class="badge">${esc(x.name)}</span><h3><a href="#x=${x.id}&q=${encodeURIComponent(q)}">${esc(x.h || "")} ${plabel(x)}</a></h3></div><p>…${xsnip(x.snip)}…</p>${x.ptag ? `<div class="tags">${tagChips(x.ptag)}</div>` : ""}</li>`).join("")}
    </ul>${xh.length > 6 ? `<details><summary class="when">Show ${xh.length - 6} more from added books</summary><ul class="results">${xh.slice(6).map(x =>
    `<li class="card" data-x="${x.id}"><div class="head"><span class="badge">${esc(x.name)}</span><h3><a href="#x=${x.id}&q=${encodeURIComponent(q)}">${esc(x.h || "")} ${plabel(x)}</a></h3></div><p>…${xsnip(x.snip)}…</p>${x.ptag ? `<div class="tags">${tagChips(x.ptag)}</div>` : ""}</li>`).join("")}</ul></details>` : ""}</div>`;
  const xhtml = html.slice(htmlBeforeX.length); html = htmlBeforeX;     // added books are shown after the built-in results
  if (state.colls && !state.colls.size) html += `<p class="empty">No books selected — tick some in “Choose books / collections”, or press “Select all”.</p>`;
  else if (!list.length && !sl.length && !xh.length) html += `<p class="empty">Nothing found. Try another spelling, turn on related words, or choose “All”.</p>`;
  html += `<ul class="results" id="res"></ul><div id="xres">${xhtml}</div>`;
  view().innerHTML = html;
  $("#fullcheck")?.addEventListener("click", () => { state.fullFor = q; results(); });
  // folded chip rows: show 6 chips and a "+N more" button
  view().querySelectorAll(".expand.folded").forEach(row => {
    const chips = [...row.querySelectorAll("[data-off]")];
    chips.slice(6).forEach(c => (c.hidden = true));
    const more = document.createElement("button");
    more.type = "button"; more.className = "chip more-chip"; more.textContent = `+${chips.length - 6} more`;
    more.onclick = e => { e.stopPropagation(); chips.forEach(c => (c.hidden = false)); more.remove(); };
    row.appendChild(more);
  });
  const ul = $("#res");
  let shown = 0;
  const more = async () => {
    await showList(list, isHit, shown, ul, vecOnly);
    shown += PAGE;
    $("#more")?.remove();
    if (ul.isConnected && shown < list.length) {
      ul.insertAdjacentHTML("afterend", `<button class="more" id="more">Show more (${(list.length - shown).toLocaleString("en-IN")} left)</button>`);
      $("#more").onclick = more;
    }
  };
  await more();
}

async function tagView(tag) {
  const my = ++searchToken;
  view().innerHTML = `<p class="status"><span class="spin"></span> Loading…</p>`;
  const td = await tagDocs(tag);
  if (my !== searchToken) return;
  document.title = `Tag: ${tag} — Vāṇī Search`;
  if (!td) { view().innerHTML = `<p class="empty">No passages carry the tag “${esc(tag)}”. <a href="#q=${encodeURIComponent(tag)}">Search it as words</a>.</p>`; return; }
  const { list, counts } = filterSort(td[1].map(i => [i, 0]));
  await sortList(list);
  renderGroups(counts);
  const words = fold(td[0], false).map(w => ({ word: w, key: key(w), exp: [{ t: w }] }));
  const isHit = makeMatcher(words);
  view().innerHTML = `<p class="status">Topic tag <span class="chip tag hit">${esc(td[0])}</span> · ${list.length} passages · <a href="#q=${encodeURIComponent(td[0])}">search as words instead</a></p>
    ${list.length ? "" : `<p class="empty">No passages with this tag in the chosen books. <a href="#tag=${encodeURIComponent(td[0])}&g=All">Show it in all books</a>.</p>`}<ul class="results" id="res"></ul>`;
  const ul = $("#res");
  let shown = 0;
  const more = async () => {
    await showList(list, isHit, shown, ul);
    shown += PAGE;
    $("#more")?.remove();
    if (ul.isConnected && shown < list.length) {
      ul.insertAdjacentHTML("afterend", `<button class="more" id="more">Show more</button>`);
      $("#more").onclick = more;
    }
  };
  await more();
}

const COM_HEAD = /^(VCT|BV|Translation|Purport|Text|Chapter|Commentary|COMMENTARY|PURPORT|TRANSLATION|Jiva Goswami|Sanatana Goswami|Visvanatha|Śrīdhara|Sridhara|Viśvanātha|Baladeva)\b.{0,40}$/;
function paras(text, isHit, speakers, headings) {
  return text.split("\n").filter(Boolean).map(p => {
    if (headings && COM_HEAD.test(p)) return `<h3 class="ch">${esc(p)}</h3>`;
    const m = speakers && p.match(/^([A-Z][^\s:]{0,20}(?: [^\s:]{1,20}){0,3}):\s+(.*)$/u);
    return m ? `<p><span class="sp">${esc(m[1])}:</span> ${hl(m[2], isHit)}</p>` : `<p>${hl(p, isHit)}</p>`;
  }).join("");
}

async function reader(id, q) {
  const my = ++searchToken;
  id = +id;
  view().innerHTML = `<p class="status"><span class="spin"></span> Opening…</p>`;
  if (!Number.isInteger(id) || id < 0 || id >= M.n) { view().innerHTML = `<p class="empty">This passage link is not valid. <a href="#">Go to search</a></p>`; return; }
  const [d, R] = await Promise.all([doc(id), get("refs.json")]);
  REFS = R; SELF_REFS = selfKeys(d?.r);                           // links to other verses; none to this verse itself
  if (my !== searchToken) return;
  if (!d) { view().innerHTML = `<p class="empty">This passage could not be found. <a href="#">Go to search</a></p>`; return; }
  const c = collOf(id);
  const cmS = c.key === "cm" ? await cmStructure().catch(() => null) : null;
  const hotSub = new URLSearchParams(location.hash.slice(1)).get("sub");
  const pageDoc = ["cm", "katha", "pune"].includes(c.key);   // one passage per PDF page: the page is named by its page number, not by the section it happens to be in
  const res = q && !REF_RE.test(foldStr(q)) ? await search(q) : null;
  const isHit = res ? makeMatcher(res.groups) : null;
  document.title = `${d.r || d.t} — Vāṇī Search`;
  const host = d.u ? new URL(d.u).hostname.replace(/^www\./, "") : "";
  const sub = [d.h, d.d, d.p, d.pg].filter(Boolean).join(" · ");
  const srcLabel = host === "drive.google.com" ? "Open the PDF (Google Drive) ↗" : `Open original on ${esc(host)} ↗`;
  let h = `<article class="reader" style="--fs:${store.get("fs", 1)}">
    <div class="crumbs"><button class="back" id="back">← ${q ? "Back to results" : "Back"}</button><span class="badge">${esc(c.name)}</span></div>
    ${pageDoc ? `<h1>${esc(/^\d/.test(d.pg || "") ? "p. " + d.pg : d.pg || d.t)}</h1>${c.group === "Articles" && d.h ? `<div class="sub">${esc(d.h)}</div>` : ""}` : `<h1>${esc(d.r && d.r !== d.t ? d.r : d.t)}</h1>${d.r && d.r !== d.t ? `<div class="sub">${esc(d.t)}</div>` : ""}
    ${sub ? `<div class="sub">${esc(sub)}</div>` : ""}`}
    <div class="source">
      ${d.pdf ? `<a class="btn primary" href="${pdfLink(d, q)}">📄 Open as PDF ↗</a>${c.group === "Articles" ? "" : `<a class="btn" href="pdf/${esc(d.pdf)}" download>⤓ Download ${esc((d.h || "").split(" · ")[0])} PDF</a>`}`
        : d.pp != null ? `<a class="btn primary" href="${pdfLink(d, q)}">📄 Open the PDF at this page ↗</a>`
        : isTalk(c) ? (d.lid ? `<a class="btn primary" href="${LISTEN_URL(d.lid)}">🔊 Listen Now</a>` : "")
        : isVedabase(c, d) ? vedabaseBtn(d)
        : d.u ? `<a class="btn primary" href="${esc(d.u)}">${srcLabel}</a>` : ""}
      <button class="btn" id="share">↗ Share</button>
      <button class="btn" id="bmk" aria-pressed="${isBookmarked("#d=" + id)}">${isBookmarked("#d=" + id) ? "🔖 Bookmarked" : "🔖 Bookmark"}</button>
      <button class="btn" id="copy">Copy</button>
      <span class="fsz"><button class="btn" id="fsminus" aria-label="Smaller text">A−</button><button class="btn" id="fsplus" aria-label="Bigger text">A+</button></span>
    </div>`;

  if (d.dv) h += `<h2>Verse</h2><div class="dv">${esc(d.dv)}</div>`;
  if (d.tr) h += `<div class="tr">${hl(d.tr, isHit)}</div>`;
  const brief = isVedabase(c, d);       // read the full text on Vedabase.io
  if (d.sy && !brief) h += `<h2>Word for word</h2><div class="sy">${d.sy.split(";").map(p => { const [a, b] = p.split("—"); return b ? `<i>${hl(a.trim(), isHit)}</i> — ${hl(b.trim(), isHit)}` : hl(p, isHit); }).join("; ")}</div>`;
  if (d.tl && !brief) h += `<h2>Translation</h2><div class="tl">${hl(d.tl, isHit)}</div>${d.cr ? `<div class="credit">${esc(d.cr)}</div>` : ""}`;
  if (d.s) h += `<h2>Summary</h2><div class="sum">${hl(d.s, isHit)}<small>${brief ? "AI-generated summary — read the full text on Vedabase.io." : isTalk(c) ? "AI-generated summary of the recording." : "AI-generated summary — read the original text below."}</small></div>`;
  if (d.g?.length) h += `<h2>Topic tags</h2><div class="tags" style="display:flex;flex-wrap:wrap;gap:6px">${d.g.map(t => `<a class="chip tag" href="#tag=${encodeURIComponent(t)}">${esc(t)}</a>`).join("")}</div>`;
  if (c.group === "Letters") {
    const lt = await letterTopics().catch(() => null), ks = lt?.byDoc.get(id) || [];
    if (lt) h += `<h2>Topics</h2><div class="tags" style="display:flex;flex-wrap:wrap;gap:6px;align-items:center">${ks.map(k => `<a class="chip tag" href="#book=letters&view=topic&t=${encodeURIComponent(k)}">${esc(lt.titles.get(k) || k)}</a>`).join("") || `<span class="when">none yet</span>`}${auth.get()?.role === "admin" ? `<button type="button" class="btn small" id="edit-topics">🏷 Edit topics</button>` : ""}</div>`;
  }
  if (brief) h += `<div class="source vb-bottom">${vedabaseBtn(d)}</div>`;
  if (d.b && !brief && !isTalk(c)) {
    const bookLike = c.group === "Books" || c.group === "Other Scriptures";   // Rāmāyaṇa keeps its original look
    const label = c.group === "Articles" ? "Page text" : c.key === "cb" ? "Commentary (Gauḍīya-bhāṣya)" : bookLike ? (d.dv ? "Purport" : "Text") : c.group === "Letters" ? "Letter"
      : c.group === "Ācārya commentaries" ? "Commentaries" : "Transcript";
    h += `<h2>${label}</h2><div class="body">${cmS ? cmParas(d, cmS, isHit, hotSub) : paras(d.b, isHit, !bookLike && c.group !== "Letters" && c.group !== "Ācārya commentaries" && c.group !== "Articles", c.group === "Ācārya commentaries")}</div>`;
  }
  // article / story pages: the page exactly as in the PDF (the PDF part is only fetched when this is opened)
  if (c.group === "Articles" && d.pdf) h += `<details class="orig-page" data-src="pdf/${esc(d.pdf)}#page=${d.pdfp}&view=FitH"><summary>Show the original PDF page</summary><div class="orig-box"></div></details>`;
  // links between verses and the lectures given on them
  const rk = d.r ? Object.keys(R.refs).find(k => R.refs[k].includes(id)) : null;
  const lec = rk ? R.lectures[rk] || [] : [];
  const other = rk ? R.refs[rk].filter(x => collOf(x) !== c && !collOf(x).hidden) : [];
  if (other.length) {
    h += `<h2>Also read this verse in</h2><div class="lect">${other.map(x => { const oc = collOf(x);
      return `<a class="btn" href="#d=${x}${q ? "&q=" + encodeURIComponent(q) : ""}${filt()}">${oc.group === "Ācārya commentaries" ? "📜 " : "📖 "}${esc(oc.name)} →</a>`; }).join("")}</div>`;
  }
  if (lec.length) {
    const ms = await Promise.all(lec.map(meta));
    h += `<h2>Lectures on this verse</h2><div class="lect">${ms.map((m, i) => `<a class="btn" href="#d=${lec[i]}">🔊 ${esc(m[3])} · ${esc(m[4])}</a>`).join("")}</div>`;
  }
  const vm = c.key.startsWith("lec-") && d.t.match(/^(Bhagavad-gītā|Śrīmad-Bhāgavatam|Śrī Caitanya-caritāmṛta, (Ādi|Madhya|Antya)-līlā)\s+(\d+(?:\.\d+)+)/);
  if (vm) {
    const ref = await refLookup(`${vm[1].startsWith("Bh") ? "bg" : vm[1].startsWith("Ś") && !vm[2] ? "sb" : "cc " + foldStr(vm[2] || "")} ${vm[3]}`);
    if (ref) h += `<h2>Verse</h2><a class="btn" href="#d=${ref.ids[0]}">Read the verse and purport (${esc((await meta(ref.ids[0]))[2])})</a>`;
  }
  h += await relatedHtml(id, c).catch(() => "");
  const prev = id > c.start ? await meta(id - 1) : null, next = id < c.end - 1 ? await meta(id + 1) : null;
  const lab = m => esc((m[2] || m[1]).replace(/^Letter to:\s*/, "")) + (m[3] && !m[2] ? ` · ${esc(m[3])}` : "");
  const kind = ["cm", "katha", "pune"].includes(c.key) ? "page" : c.group === "Letters" ? "letter" : c.group === "Books" || c.group === "Other Scriptures" || c.group === "Ācārya commentaries" ? "verse" : "talk";
  const qs = (q ? "&q=" + encodeURIComponent(q) : "") + filt();
  h += `<nav class="pn" aria-label="Previous and next">${prev ? `<a class="btn pnb" href="#d=${id - 1}${qs}"><small>← Previous ${kind}</small>${lab(prev)}</a>` : "<span></span>"}${next ? `<a class="btn pnb nx" href="#d=${id + 1}${qs}"><small>Next ${kind} →</small>${lab(next)}</a>` : ""}</nav></article>`;
  view().innerHTML = h;
  view().querySelector(".orig-page")?.addEventListener("toggle", ev => { const dt = ev.target; if (dt.open && !dt.dataset.on) { dt.dataset.on = 1; dt.querySelector(".orig-box").innerHTML = `<iframe src="${dt.dataset.src}" title="Original PDF page" loading="lazy"></iframe>`; } });
  view().querySelectorAll(".rb-alt").forEach(sp => { sp.onclick = e => { e.preventDefault(); e.stopPropagation(); location.hash = sp.dataset.href.slice(1); }; });
  trackLocation({ h: "#d=" + id, t: d.r && d.r !== d.t ? d.r : d.t, b: c.name, s: [d.h, d.d, d.p, d.pg].filter(Boolean).join(" · ") });
  if (hotSub) setTimeout(() => document.getElementById("sb-" + hotSub)?.scrollIntoView({ behavior: "smooth", block: "center" }), 250);
  window.scrollTo(0, 0);
  $("#back").onclick = () => (history.length > 1 ? history.back() : writeHash({}));
  const link = `${location.origin}${location.pathname}#d=${id}`;
  $("#copy").onclick = async e => {
    try { await navigator.clipboard.writeText(shareText(d)); e.target.textContent = "Copied ✓"; } catch { prompt("Copy:", shareText(d)); }
  };
  $("#share").onclick = () => share(d, link);
  $("#bmk").onclick = () => bookmarkHere();
  const setFs = s => { const v = Math.min(1.6, Math.max(0.8, Math.round((store.get("fs", 1) + s) * 10) / 10)); store.set("fs", v); $(".reader").style.setProperty("--fs", v); };
  $("#fsminus").onclick = () => setFs(-0.1);
  $("#fsplus").onclick = () => setFs(0.1);
  $("#edit-topics")?.addEventListener("click", () => editLetterTopics(id, d.t, () => reader(id, q)));
  const marks = [...view().querySelectorAll(".body mark, .tl mark, .sy mark")];
  if (marks.length) {
    let i = -1;
    const bar = document.createElement("div");
    bar.className = "jump";
    bar.innerHTML = `<button class="btn" id="mprev">↑</button><button class="btn" id="mnext">Next match ↓ <span id="mi">${marks.length}</span></button>`;
    view().appendChild(bar);
    const go = s => { i = (i + s + marks.length) % marks.length; marks[i].scrollIntoView({ behavior: "smooth", block: "center" }); $("#mi").textContent = `${i + 1}/${marks.length}`; };
    $("#mnext").onclick = () => go(1);
    $("#mprev").onclick = () => go(-1);
  }
}

// ---------------------------------------------------------------- Advanced Search panel (collapsed by default)
const ABBR = { bg: "BG", sb: "SB", cc: "CC", cb: "CB", ck: "CK", cm: "CM", katha: "Katha", pune: "Pune", noi: "NOI", nod: "NOD", kb: "KB", vr: "VR" };
const advMsg = m => { const e = $("#adv-msg"); if (e) e.textContent = m || ""; };
function advInit() {
  const box = $("#adv"); if (!box) return;
  const fillBooks = async () => {
    const bs = await xbooks(); let html = `<option value="">Any book</option>`, last = "";
    for (const c of M.collections.filter(c => !c.hidden)) { if (c.group !== last) { html += `${last ? "</optgroup>" : ""}<optgroup label="${esc(c.group)}">`; last = c.group; } html += `<option value="c:${esc(c.key)}">${esc(c.name)}${ABBR[c.key] ? " (" + ABBR[c.key] + ")" : ""}</option>`; }
    html += last ? "</optgroup>" : "";
    if (bs.length) html += `<optgroup label="Added books">${bs.map(b => `<option value="x:${b.id}">${esc(b.name)}</option>`).join("")}</optgroup>`;
    $("#adv-book").innerHTML = html; advSync();
  };
  fillBooks();
  $("#adv-ex").innerHTML = ["(chanting OR japa) AND attention", '"holy name"', "devot*", "NEAR(chanting attention, 10)", "japa -maya"].map(e => `<button type="button" class="chip" data-ex="${esc(e)}">${esc(e)}</button>`).join("");
  $("#adv-ex").onclick = e => { const b = e.target.closest("[data-ex]"); if (b) { $("#q").value = b.dataset.ex; state.off.clear(); state.adv = false; writeHash({ q: b.dataset.ex }); } };
  $("#adv-go").onclick = advSearch;
  $("#adv-ref-go").onclick = () => { const v = $("#adv-ref").value.trim(); if (v) { $("#q").value = v; state.off.clear(); state.adv = false; writeHash({ q: v }); } };
  $("#adv-ref").onkeydown = e => { if (e.key === "Enter") { e.preventDefault(); $("#adv-ref-go").click(); } };
  $("#adv-clear").onclick = advClear;
  box.addEventListener("keydown", e => { if (e.key === "Enter" && e.target.matches("input")) { e.preventDefault(); advSearch(); } });
}
function advSync() {
  if (!$("#adv-cats")) return;
  const gs = [...GROUPS, ...EXTRA_GROUPS], on = groupSet();
  const want = gs.join("|");
  if ($("#adv-cats").dataset.k !== want) { $("#adv-cats").dataset.k = want; $("#adv-cats").innerHTML = gs.map(g => `<label><input type="checkbox" value="${esc(g)}"> ${esc(g)}</label>`).join(""); }
  $("#adv-cats").querySelectorAll("input").forEach(i => { i.checked = !!on && on.has(i.value); });
  $("#adv-author").value = state.au || "";
  const sel = $("#adv-book");
  if (sel) sel.value = state.xb && state.xb.size === 1 ? "x:" + [...state.xb][0] : state.colls && state.colls.size === 1 ? "c:" + [...state.colls][0] : "";
  $("#advon").hidden = !(state.adv || state.au || state.xb || (state.colls && state.colls.size === 1));
}
function advSearch() {
  const v = id => $(id).value.trim();
  const q = fromAdvanced({ main: v("#q"), all: v("#adv-all"), any: v("#adv-any"), exact: v("#adv-exact"), none: v("#adv-none") });
  const fields = ["#adv-all", "#adv-any", "#adv-exact", "#adv-none"].some(id => v(id));
  if (!q) { advMsg("Type at least one word to search for."); return; }
  advMsg("");
  const cats = [...$("#adv-cats").querySelectorAll("input:checked")].map(i => i.value);
  state.group = cats.length ? cats.join(",") : "All";
  state.au = v("#adv-author");
  const bk = $("#adv-book").value;
  if (bk.startsWith("c:")) { state.colls = new Set([bk.slice(2)]); state.xb = null; }
  else if (bk.startsWith("x:")) { state.xb = new Set([+bk.slice(2)]); state.colls = new Set(); }
  else if (state.colls && state.colls.size === 1 || state.xb) { state.colls = null; state.xb = null; }
  state.off.clear(); state.adv = fields; state.fullFor = "";
  $("#q").value = q;
  writeHash({ q });
}
function advClear() {
  for (const id of ["#adv-all", "#adv-any", "#adv-exact", "#adv-none", "#adv-author"]) $(id).value = "";
  $("#adv-book").value = ""; $("#adv-cats").querySelectorAll("input").forEach(i => { i.checked = false; });
  advMsg("");
  state.group = "All"; state.au = ""; state.xb = null; state.colls = null; state.adv = false;
  if (state.q) writeHash({ q: state.q }); else advSync();
}

function installHelp() {
  const ua = navigator.userAgent;
  const ios = /iPhone|iPad|iPod/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const android = /Android/.test(ua);
  const safariMac = /Macintosh/.test(ua) && /Safari/.test(ua) && !/Chrome|Chromium|Edg/.test(ua);
  const steps = ios ? ["Open this site in <b>Safari</b>.", "Tap the <b>Share</b> button (square with ↑).", "Tap <b>Add to Home Screen</b>, then <b>Add</b>."]
    : android ? ["Open this site in <b>Chrome</b>.", "Tap the <b>⋮</b> menu (top right).", "Tap <b>Install app</b> (or <b>Add to Home screen</b>)."]
    : safariMac ? ["In Safari's menu bar choose <b>File → Add to Dock…</b>"]
    : ["Click the <b>install icon</b> at the right end of the address bar (a screen with ↓), <i>or</i>", "open the <b>⋮</b> menu → <b>Cast, save and share</b> → <b>Install page as app…</b>", "If you installed it before, open it from your apps / dock."];
  const box = document.createElement("div");
  box.className = "modal";
  box.innerHTML = `<div class="modal-in" role="dialog" aria-label="Install Vāṇī Search"><img src="icons/icon-192.png" alt="" width="56" height="56">
    <h3>Install Vāṇī Search as an app</h3><ol>${steps.map(s => `<li>${s}</li>`).join("")}</ol>
    <p class="when">It then opens like an app from your home screen, and passages you have opened also work offline.</p>
    <button class="btn primary" id="modal-ok">OK</button></div>`;
  document.body.appendChild(box);
  const close = () => box.remove();
  box.onclick = e => { if (e.target === box) close(); };
  $("#modal-ok").onclick = close;
}

// ---------------------------------------------------------------- router & events
// if anything fails (e.g. an old cached app meeting new data), never leave the page stuck on "Opening…"
async function hardRefresh() {
  try { for (const r of await navigator.serviceWorker?.getRegistrations() || []) await r.unregister(); } catch {}
  try { for (const k of await caches.keys()) await caches.delete(k); } catch {}
  location.reload();
}
function showError(e) {
  console.error(e);
  view().innerHTML = `<div class="empty"><p>Sorry — this page could not be opened. The app may have just been updated.</p>
    <button class="btn primary" id="hard">↻ Refresh the app</button></div>`;
  $("#hard").onclick = hardRefresh;
}
async function route() {
  try { await route1(); } catch (e) { showError(e); }
}
async function route1() {
  SELF_REFS = new Set(); refsReady();
  const h = readHash();
  const hp = new URLSearchParams(location.hash.slice(1));
  const keep = (h.d != null || h.tag) && !hp.has("g") && !hp.has("c");  // opening a passage or a tag never resets the filter
  state.q = h.q; state.adv = h.adv; state.exact = h.ex; state.sortSet = h.sortSet; state.related = h.rel; state.sort = h.sort; state.meaning = h.mean && !!SEMANTIC.url;
  if (!keep) { state.group = h.g; state.colls = h.c ? new Set(h.c === "-" ? [] : h.c.split(",")) : null; state.au = h.au; state.xb = h.xb ? new Set(h.xb.split(",").map(Number).filter(Number.isInteger)) : null; }
  state.off = new Set(h.off ? h.off.split(",") : []);
  // never rewrite what is in the box: the live search (and every route change) used to put the trimmed query back, which removed a
  // typed trailing space ("Krishna " -> "Krishna") so the next word stuck to it ("Krishnais"). Only a different query (back button,
  // a link, a chip) replaces the text.
  { const qi = $("#q"), want = h.d ? qi.value : h.tag ? "" : h.q; if (qi.value.trim() !== want.trim()) qi.value = want; }
  $("#related").checked = state.related;
  $("#exact").checked = state.exact;
  $("#meaning").checked = state.meaning;
  $("#sort").value = state.sort;
  renderGroups();
  advSync();
  const page = location.hash.slice(1);
  if (page === "saved" || page === "bookmarks") return bookmarksView();
  if (page === "history") return historyView();
  if (page === "reviews") return reviewsView();
  if (page === "about") return aboutView();
  if (page === "library") return libraryView();
  if (page === "admin") return adminView();
  if (hp.get("book")) return bookView(hp.get("book"), hp.get("view"), hp.get("t"));
  if (hp.get("xbook")) return xbookView(hp.get("xbook"));
  if (hp.get("x")) return xpageView(hp.get("x"), h.q);
  if (h.d != null) return reader(h.d, h.q);
  if (h.tag) return tagView(h.tag);
  if (h.q) { const cm = parseCmRef(h.q); if (cm) return navigateCm(cm); }
  if (h.q) { const nav = parseDirectNavigationQuery(h.q); if (nav) return navigateCommand(nav); }
  if (h.q) return results();
  home();
}

function bind() {
  $("#form").onsubmit = e => { e.preventDefault(); state.off.clear(); state.adv = false; writeHash({ q: $("#q").value.trim() }); };
  let timer;
  $("#q").oninput = () => {
    clearTimeout(timer);
    const v = $("#q").value.trim();
    if (v.length >= 3 && !parseDirectNavigationQuery(v) && !looksLikeNavigationStart(v) && !parseCmRef(v) && !/^\s*c\.?\s*m\.?\s*[\d.]*\s*$/i.test(v)) timer = setTimeout(() => { state.off.clear(); writeHash({ q: v }, false); }, 450);
  };
  $("#related").onchange = e => { state.related = e.target.checked; writeHash({}, false); };
  $("#exact").onchange = e => { state.exact = e.target.checked; writeHash({}, false); };
  $("#meaning").onchange = e => { state.meaning = e.target.checked; writeHash({}, false); };
  $("#sort").onchange = e => { state.sort = e.target.value; writeHash({}, false); };
  $("#groups").onclick = e => {
    const b = e.target.closest("[data-g]");
    if (!b) return;
    // "All" clears the choice; any other button adds / removes that category (several allowed)
    const g = b.dataset.g, cur = state.colls ? new Set() : (groupSet() || new Set());
    if (g === "All") cur.clear(); else if (cur.has(g)) cur.delete(g); else cur.add(g);
    state.group = cur.size ? [...cur].join(",") : "All"; state.colls = null; writeHash({}, false);
  };
  $("#colls").onclick = e => {
    const b = e.target.closest("[data-sel]");
    if (!b) return;
    const s = b.dataset.sel, en = new Set(enabledColls());
    const inG = g => M.collections.filter(c => c.group === g).map(c => c.key);
    if (s === "all") { state.colls = null; state.group = "All"; return writeHash({}, false); }
    if (s === "none") en.clear();
    else if (s.startsWith("g:")) inG(s.slice(2)).forEach(k => en.add(k));
    else if (s.startsWith("-g:")) inG(s.slice(3)).forEach(k => en.delete(k));
    state.colls = en; writeHash({}, false);
  };
  $("#colls").onchange = e => {
    const k = e.target.dataset.c;
    if (!k) return;
    const en = new Set(enabledColls());
    e.target.checked ? en.add(k) : en.delete(k);
    state.colls = en; writeHash({}, false);
  };
  view().addEventListener("click", e => {
    const fb = e.target.closest("[data-vote]");
    if (fb) {
      e.stopPropagation();
      const box = fb.closest("[data-fb]");
      sendFeedback(state.q, +box.dataset.fb, +fb.dataset.vote);
      box.innerHTML = `<span class="when">${fb.dataset.vote === "1" ? "🙏 thanks" : "🙏 noted — we'll improve this"}</span>`;
      return;
    }
    const off = e.target.closest("[data-off]"), on = e.target.closest("[data-on]");
    if (off) { state.off.add(off.dataset.off); return writeHash({}, false); }
    if (on) { state.off.delete(on.dataset.on); return writeHash({}, false); }
    const c = e.target.closest(".card");
    if (c && !e.target.closest("a, button")) {
      const q = state.q ? "&q=" + encodeURIComponent(state.q) : "";
      if (c.dataset.id) location.hash = `d=${c.dataset.id}${q}${filt()}`;
      else if (c.dataset.x) location.hash = `x=${c.dataset.x}${q}`;   // passage of an admin-added book
    }
  });
  view().addEventListener("keydown", e => {
    const c = e.target.closest(".card");
    if (c && e.key === "Enter") c.click();
  });
  $("#home-link").onclick = e => { e.preventDefault(); $("#q").value = ""; state.q = ""; writeHash({ q: "" }); };
  $("#theme").onclick = () => {
    const dark = matchMedia("(prefers-color-scheme: dark)").matches;
    const cur = document.documentElement.dataset.theme || (dark ? "dark" : "light");
    const nx = cur === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = nx;
    try { localStorage.setItem("theme", nx); } catch {}
  };
  window.addEventListener("hashchange", route);
  // keep links from inside results pointing at the reader with the query, so words stay highlighted
  document.addEventListener("click", e => {
    const a = e.target.closest('a[href^="#d="]');
    const tg = e.target.closest('a[href^="#tag="]');
    if (tg && filt() && !tg.getAttribute("href").includes("&g=") && !tg.getAttribute("href").includes("&c=")) {
      e.preventDefault(); location.hash = tg.getAttribute("href").slice(1) + filt(); return;   // tag keeps the chosen books
    }
    if (a && !a.getAttribute("href").includes("q=") && (state.q || filt())) {
      e.preventDefault();
      location.hash = a.getAttribute("href").slice(1) + (state.q ? "&q=" + encodeURIComponent(state.q) : "") + filt();
    }
  });
}

(async function init() {
  try { const t = localStorage.getItem("theme"); if (t) document.documentElement.dataset.theme = t; } catch {}
  M = await get("manifest.json");
  GROUPS = [...new Set(M.collections.filter(c => !c.hidden).map(c => c.group))];
  if (SEMANTIC.url) $("#meaning-wrap").hidden = false;
  PRIOR = new Float32Array(M.n).fill(1);
  for (const c of M.collections) PRIOR.fill(c.prior || 1, c.start, c.end);
  ENGINE = createEngine({ N: M.n, postings, postingsFull, doc, expandWord, prior: PRIOR, loadVocab });
  bind();
  advInit();
  migrateSaved();
  updateSavedCount();
  bindBookmarkMenu();
  syncLocations();
  paintLogin();
  $("#login").onclick = loginDialog;
  xbooks().then(bs => { EXTRA_GROUPS = [...new Set(bs.map(b => b.grp))].filter(g => !GROUPS.includes(g)); if (EXTRA_GROUPS.length) renderGroups(); });
  route();
  // installable app + offline cache
  if ("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "localhost")) {
    navigator.serviceWorker.register("sw.js").then(reg => {
      const send = () => navigator.serviceWorker.controller?.postMessage({ type: "version", v: M.v });
      send(); navigator.serviceWorker.addEventListener("controllerchange", send);
    }).catch(() => {});
  }
  /* v2: no Install button
  let deferred;
  const standalone = matchMedia("(display-mode: standalone)").matches || navigator.standalone;
  $("#install").hidden = !!standalone;
  window.addEventListener("beforeinstallprompt", e => { e.preventDefault(); deferred = e; });
  window.addEventListener("appinstalled", () => { $("#install").hidden = true; deferred = null; });
  $("#install").onclick = async () => {
    if (deferred) { deferred.prompt(); const r = await deferred.userChoice; deferred = null; if (r.outcome === "accepted") $("#install").hidden = true; return; }
    installHelp();
  };
  */
})();
