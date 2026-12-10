// Two extra search paths for Vāṇī Search (the ordinary short-query search in app.js is untouched):
//
//   strict(ast)   queries with explicit operators: AND, OR, NOT, "exact phrase", NEAR(a b, n), prefix*, ( ).
//                 Nothing is relaxed: no related words, no synonyms, no fuzzy matching. Spelling variants of one word
//                 (krishna / kṛṣṇa / krsna) and its inflections are the same word.
//   long(q)       long sentences and natural questions. Enhanced keyword retrieval — NOT semantic search: meaningful
//                 keywords (none dropped), the word-for-word glossary, a curated devotional synonym list, ranked by
//                 importance-weighted coverage of the whole question, word proximity and adjacent word pairs.
//
// The engine gets what it needs from app.js (index lookups) so it can also be tested in Node.
import { fold, foldStr, key, deva2iast } from "./norm.js?v=56b713ad";
import { parse, isExplicit } from "./qparse.js?v=56b713ad";
import { synonymsOf, PHRASES, QSTOP } from "./synonyms.js?v=56b713ad";

const FIELDS = ["t", "r", "s", "tl", "tr", "sy", "h", "p", "b"];
const MAX_VERIFY = 600;               // phrase / NEAR checks read the passage text: only the best 600 candidates are checked
export const toks = text => foldStr(String(text || "")).split(/[^a-z0-9]+/).filter(Boolean);
const texts = d => { const o = []; for (const f of FIELDS) if (d[f]) o.push(d[f]); if (Array.isArray(d.g)) o.push(...d.g); return o; };

// ---------------------------------------------------------------- token-stream matching (stop words included)
export function phraseIn(tokens, sets) {
  const n = sets.length;
  outer: for (let i = 0; i + n <= tokens.length; i++) { for (let j = 0; j < n; j++) if (!sets[j].has(tokens[i + j])) continue outer; return true; }
  return false;
}
// all words within a window holding at most n other tokens (the FTS5 NEAR rule: tokens between the words, not counting them)
export function nearIn(tokens, sets, n) {
  const k = sets.length, ev = [];
  tokens.forEach((t, i) => sets.forEach((s, j) => { if (s.has(t)) ev.push([i, j]); }));
  if (ev.length < k) return false;
  const cnt = new Array(k).fill(0); let have = 0, l = 0;
  for (let r = 0; r < ev.length; r++) {
    if (cnt[ev[r][1]]++ === 0) have++;
    while (have === k) {
      if (ev[r][0] - ev[l][0] + 1 - k <= n) return true;
      if (--cnt[ev[l][1]] === 0) have--;
      l++;
    }
  }
  return false;
}
const minGap = (A, B) => { let best = Infinity; for (const a of A) for (const b of B) { const d = Math.abs(a - b); if (d < best) best = d; if (best <= 1) return best; } return best; };

// FTS5 phrases cannot hold alternatives, so a phrase becomes one phrase per combination of spellings. To keep that small (and both
// engines identical) the least common variants are dropped until at most 64 combinations remain; the typed spelling always stays.
const MAX_COMBOS = 64;
export function shrinkAlts(lists) {
  const prod = () => lists.reduce((a, l) => a * l.length, 1);
  while (prod() > MAX_COMBOS) { let k = -1, m = 1; lists.forEach((l, i) => { if (l.length > m) { m = l.length; k = i; } }); if (k < 0) break; lists[k].pop(); }
  return lists;
}
export const classify = (raw, explicitAdvanced = false) => {
  if (explicitAdvanced || isExplicit(raw)) return "strict";
  const words = String(raw || "").trim().split(/\s+/).filter(Boolean);
  if (words.length >= 9) return "long";
  if (words.length >= 5 && (/\?\s*$/.test(raw) || /^(how|what|why|when|where|who|which|can|could|should|would|is|are|do|does|shall|tell|explain)\b/i.test(raw.trim()))) return "long";
  return "short";
};

export function createEngine(dep) {
  const { N, postings, doc, expandWord, prior, loadVocab } = dep;
  const full = dep.postingsFull || postings;          // strict queries need every passage, not only the best 5,000 of a very common word

  // ------------------------------------------------------------ strict
  // one raw word -> how to match it
  async function resolveWord(raw, prefix, notes) {
    const w0 = deva2iast(raw), lit = toks(w0);
    if (!lit.length) return null;
    const f = fold(w0, false);
    if (!f.length) { if (!prefix) { notes.push(`“${raw}” is a very common word and is not searched on its own`); } return { stop: true, lit }; }
    if (lit.length > 1) return { multi: lit };
    if (prefix) {
      if (f[0].length < 3) { notes.push(`“${raw}*”: type at least 3 letters before the *`); return { alts: [] }; }
      const v = await loadVocab(f[0]);
      if (v.total > v.terms.length) notes.push(`“${raw}*” matches ${v.total.toLocaleString("en-IN")} words; the ${v.terms.length} commonest are used`);
      return { alts: v.terms, w: f[0], prefix: true };
    }
    const e = await expandWord(f[0], false);
    return { alts: e.exp.map(x => x.t), w: f[0] };
  }
  async function union(alts, w) {
    const m = new Map();
    for (const t of alts) {
      const { ids, sc } = await full(t), wt = t === w ? 1 : 0.8;
      for (let i = 0; i < ids.length; i++) { const v = sc[i] * wt; if ((m.get(ids[i]) || 0) < v) m.set(ids[i], v); }
    }
    return m;
  }
  const intersect = (maps) => {
    maps = [...maps].sort((a, b) => a.size - b.size);
    const out = new Map();
    for (const [id, s] of maps[0]) { let tot = s, ok = true; for (let k = 1; k < maps.length; k++) { const v = maps[k].get(id); if (v == null) { ok = false; break; } tot += v; } if (ok) out.set(id, tot); }
    return out;
  };
  async function evalNode(n, ctx) {
    switch (n.t) {
      case "term": {
        const r = await resolveWord(n.w, n.p, ctx.notes);
        if (!r || r.stop) return null;
        if (r.multi) return evalNode({ t: "phrase", ws: r.multi }, ctx);
        ctx.leaves.push({ word: n.w, alts: r.alts, w: r.w });
        return union(r.alts, r.w);
      }
      case "phrase": case "near": {
        const pos = [];                                              // one entry per word position: {alts} or {lit} for a very common word
        for (const raw of n.ws) {
          const r = await resolveWord(raw, false, ctx.notes);
          if (!r) continue;
          if (r.stop) { pos.push({ alts: [...new Set(r.lit)], stop: true }); continue; }
          if (r.multi) { for (const t of r.multi) pos.push({ alts: [t], w: t }); continue; }
          pos.push({ alts: [...r.alts], w: r.w, raw });
        }
        shrinkAlts(pos.filter(x => !x.stop).map(x => x.alts));       // shrinks in place
        const sets = [], maps = [];
        for (const x of pos) {
          sets.push(new Set(x.alts));
          if (x.stop) continue;
          maps.push(await union(x.alts, x.w));
          if (x.raw) ctx.leaves.push({ word: x.raw, alts: x.alts, w: x.w });
        }
        if (!maps.length) { ctx.notes.push(`${n.t === "phrase" ? "The phrase" : "NEAR"} “${n.ws.join(" ")}” has only very common words: add a rarer word`); return new Map(); }
        if (sets.length < 2) return maps[0];
        const cand = intersect(maps), order = [...cand].sort((a, b) => b[1] - a[1]);
        if (order.length > ctx.limit) ctx.truncated = Math.max(ctx.truncated, order.length);
        const keep = new Map();
        for (let i = 0; i < Math.min(order.length, ctx.limit); i += 24) {
          const batch = order.slice(i, i + 24), docs = await Promise.all(batch.map(([id]) => doc(id)));
          batch.forEach(([id, s], k) => {
            const d = docs[k]; if (!d) return;
            if (texts(d).some(tx => (n.t === "phrase" ? phraseIn(toks(tx), sets) : nearIn(toks(tx), sets, n.n)))) keep.set(id, s * 1.15);
          });
        }
        return keep;
      }
      case "and": {
        const pos = [], neg = [];
        for (const k of n.c) (k.t === "not" ? neg : pos).push(k);
        const ms = (await Promise.all(pos.map(k => evalNode(k, ctx)))).filter(Boolean);
        if (!ms.length) return null;
        let m = ms.length === 1 ? ms[0] : intersect(ms);
        for (const k of neg) {
          const x = await evalNode(k.c[0], { ...ctx, leaves: [] });
          if (x) { m = new Map(m); for (const id of x.keys()) m.delete(id); }
        }
        return m;
      }
      case "or": {
        const ms = (await Promise.all(n.c.map(k => evalNode(k, ctx)))).filter(Boolean);
        if (!ms.length) return null;
        const m = new Map();
        for (const x of ms) for (const [id, s] of x) m.set(id, (m.get(id) || 0) + s);
        return m;
      }
      case "not": return null;
    }
    return null;
  }
  async function strict(raw, { verifyLimit = MAX_VERIFY } = {}) {
    const { ast, error } = parse(raw);
    if (error || !ast) return { error: error || "Nothing to search for.", hits: [], groups: [], notes: [] };
    const ctx = { notes: [], leaves: [], truncated: 0, limit: verifyLimit };
    const m = await evalNode(ast, ctx);
    const seen = new Set(), groups = [];
    for (const l of ctx.leaves) { if (seen.has(l.word)) continue; seen.add(l.word); groups.push({ word: l.w || l.word, key: key(l.w || l.word), exp: l.alts.slice(0, 60).map(t => ({ t, w: 1, kind: "word" })), tags: [] }); }
    const hits = m ? [...m].map(([id, s]) => [id, s * prior[id]]) : [];
    if (!m) ctx.notes.push("Nothing searchable in this query.");
    return { ast, hits, groups, notes: ctx.notes, truncated: ctx.truncated, checked: Math.min(ctx.truncated, ctx.limit), mode: "strict" };
  }

  // ------------------------------------------------------------ long questions
  async function longGroups(raw, related, off = new Set()) {
    const text = deva2iast(raw);
    const low = toks(text), joined = " " + low.join(" ") + " ";
    const content = [];
    for (const w of fold(text, false)) if (!QSTOP.has(w) && !content.includes(w)) content.push(w);
    const groups = [], have = new Set();
    for (const w of content) {
      const e = await expandWord(w, related);
      const exp = e.exp.filter(x => x.kind === "word" || !off.has(x.t)).map(x => ({ ...x })), seen = new Set(exp.map(x => x.t));
      for (const s of synonymsOf(w)) if (/^[a-z0-9]+$/.test(s) && !seen.has(s) && !off.has(s)) { seen.add(s); exp.push({ t: s, w: 0.55, kind: "synonym" }); }
      groups.push({ word: w, key: e.key, exp, tags: e.tags || [], pseudo: false }); have.add(w);
    }
    for (const [ph, ws] of Object.entries(PHRASES)) {
      const p = ph.split(/\s+/).map(foldStr).join(" ");
      if (!joined.includes(" " + p + " ")) continue;
      const exp = ws.filter(t => /^[a-z0-9]+$/.test(t)).map(t => ({ t, w: 0.5, kind: "synonym" }));
      if (exp.length && !groups.some(g => g.word === ph)) groups.push({ word: ph, key: key(ph.replace(/\s+/g, "")), exp, tags: [], pseudo: true });
    }
    // how much each group counts: rare words matter more
    await Promise.all(groups.flatMap(g => g.exp.map(e => postings(e.t))));
    for (const g of groups) {
      let df = 0; for (const e of g.exp) if (e.kind === "word" || e.kind === "variant") df = Math.max(df, (await postings(e.t)).ids.length);
      if (!df) for (const e of g.exp) df = Math.max(df, (await postings(e.t)).ids.length);
      // devotional concept words (those with curated alternatives) count a little more than general words
      for (const e of g.exp) e.df = (await postings(e.t)).ids.length;
      g.df = df; g.imp = df ? Math.pow(Math.log(1 + N / (1 + df)), 1.5) * (g.pseudo ? 0.5 : synonymsOf(g.word).length ? 1.4 : 1) : 0;
    }
    return { groups, content };
  }
  // proximity and adjacent-pair bonus of one passage (token lists per field), both in 0..1
  function bonus(fieldToks, groups, order) {
    const act = groups.filter(g => g.imp > 0);
    const sets = new Map(act.map(g => [g, new Set(g.exp.map(e => e.t))]));
    const posOf = new Map();                                  // group -> best field positions
    let bestFields = [];
    fieldToks.forEach(tk => {
      const p = new Map();
      tk.forEach((t, i) => { for (const g of act) if (sets.get(g).has(t)) { if (!p.has(g)) p.set(g, []); p.get(g).push(i); } });
      bestFields.push(p);
    });
    const top = act.filter(g => !g.pseudo).sort((a, b) => b.imp - a.imp).slice(0, 6);
    let got = 0, max = 0;
    for (let a = 0; a < top.length; a++) for (let b = a + 1; b < top.length; b++) {
      const w = top[a].imp * top[b].imp; max += w;
      let best = Infinity;
      for (const p of bestFields) if (p.has(top[a]) && p.has(top[b])) best = Math.min(best, minGap(p.get(top[a]), p.get(top[b])));
      if (best <= 12) got += w / (1 + best / 4);
    }
    const prox = max ? got / max : 0;
    let pairs = 0, hit = 0;
    for (let k = 0; k + 1 < order.length; k++) {
      pairs++;
      const A = act.find(g => g.word === order[k]), B = act.find(g => g.word === order[k + 1]);
      if (!A || !B) continue;
      for (const tk of fieldToks) {
        let ok = false;
        for (let i = 0; i < tk.length && !ok; i++) if (sets.get(A).has(tk[i])) for (let d = 1; d <= 2; d++) if (sets.get(B).has(tk[i + d])) { ok = true; break; }
        if (ok) { hit++; break; }
      }
    }
    return { prox, pair: pairs ? hit / pairs : 0 };
  }
  async function long(raw, { related = true, off } = {}) {
    const { groups, content } = await longGroups(raw, related, off);
    const live = groups.filter(g => g.imp > 0);
    if (!live.length) return { hits: [], groups, mode: "long", content };
    const total = new Float32Array(N), mImp = new Float32Array(N), mCnt = new Uint8Array(N), best = new Float32Array(N);
    let impAll = 0;
    for (const g of live) {
      best.fill(0); let mx = 0;
      for (const e of g.exp) {
        const { ids, sc } = await postings(e.t);
        for (let i = 0; i < ids.length; i++) { const v = sc[i] * e.w; if (v > best[ids[i]]) best[ids[i]] = v; }
      }
      for (let i = 0; i < N; i++) if (best[i] > mx) mx = best[i];
      impAll += g.imp;
      if (!mx) continue;
      for (let i = 0; i < N; i++) if (best[i] > 0) { total[i] += g.imp * best[i] / mx; mImp[i] += g.imp; mCnt[i]++; }
    }
    // not every word is needed, but one stray common word is not an answer: with 3+ keywords ask for two
    const need = live.length >= 3 ? 2 : 1;
    let hits = [];
    for (let i = 0; i < N; i++) if (mCnt[i] >= need) hits.push([i, total[i] * Math.pow(mImp[i] / impAll, 1.5) * prior[i]]);
    if (hits.length < 20 && need > 1) { hits = []; for (let i = 0; i < N; i++) if (mCnt[i] >= 1) hits.push([i, total[i] * Math.pow(mImp[i] / impAll, 1.5) * prior[i]]); }
    hits.sort((a, b) => b[1] - a[1]);
    // look at the text of the best 60: words close together and in the question's own order count more
    // each passage looked at is a download of its shard: fewer on a slow or data-saving connection
    const conn = typeof navigator !== "undefined" ? navigator.connection : null;
    const head = hits.slice(0, conn && (conn.saveData || /(^|-)(2g|3g)$/.test(conn.effectiveType || "")) ? 15 : 40);
    for (let i = 0; i < head.length; i += 20) {
      const batch = head.slice(i, i + 20), docs = await Promise.all(batch.map(h => doc(h[0])));
      batch.forEach((h, k) => {
        const d = docs[k]; if (!d) return;
        const b = bonus(texts(d).map(toks), live, content);
        h[1] *= 1 + 0.6 * b.prox + 0.5 * b.pair;
      });
    }
    hits.sort((a, b) => b[1] - a[1]);
    return { hits, groups, mode: "long", content };
  }
  // passage text of an added-book hit: same idea, on the text the server sent back
  function scoreText(text, groups, content) {
    const live = groups.filter(g => g.imp > 0); if (!live.length) return 0;
    const tk = toks(text), present = new Set(tk);
    let cov = 0, tot = 0;
    for (const g of live) { tot += g.imp; if (g.exp.some(e => present.has(e.t))) cov += g.imp * Math.max(...g.exp.filter(e => present.has(e.t)).map(e => e.w)); }
    if (!cov) return 0;
    const b = bonus([tk], live, content);
    return (cov / tot) * (1 + 0.6 * b.prox + 0.5 * b.pair);
  }
  // the same query tree for the server (SQLite FTS5): every word carries its spelling variants; very common words are dropped
  // here exactly as they are in strict(), so both engines answer the same question
  async function serverAst(n, notes = []) {
    const w1 = async (raw, out) => {
      const r = await resolveWord(raw, false, notes);
      if (!r) return;
      if (r.stop) { for (const t of r.lit) out.push([t]); return; }
      if (r.multi) { for (const t of r.multi) out.push([t]); return; }
      out.push(r.alts);
    };
    switch (n.t) {
      case "term": {
        const r = await resolveWord(n.w, n.p, notes);
        if (!r || r.stop) return null;
        if (r.multi) return { t: "phrase", w: r.multi.map(x => [x]) };
        if (n.p) return r.alts.length ? { t: "term", a: [fold(deva2iast(n.w), false)[0]], p: 1 } : null;
        return { t: "term", a: r.alts };
      }
      case "phrase": case "near": {
        const w = []; for (const raw of n.ws) await w1(raw, w);
        shrinkAlts(w.filter(l => l.length > 1 || true).map(l => l));      // same shrinking as strict(): literal (common) words have one spelling
        if (w.length < 2) return w.length ? { t: "term", a: w[0] } : null;
        return n.t === "phrase" ? { t: "phrase", w } : { t: "near", w, n: n.n };
      }
      case "and": case "or": {
        const c = (await Promise.all(n.c.map(k => serverAst(k, notes)))).filter(Boolean);
        if (!c.length) return null;
        if (n.t === "and" && !c.some(k => k.t !== "not")) return null;
        return c.length === 1 && c[0].t !== "not" ? c[0] : { t: n.t, c };
      }
      case "not": { const k = await serverAst(n.c[0], notes); return k ? { t: "not", c: [k] } : null; }
    }
    return null;
  }
  return { strict, long, longGroups, scoreText, serverAst };
}
