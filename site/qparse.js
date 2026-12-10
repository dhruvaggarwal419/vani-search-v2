// Query language of Vāṇī Search (pure functions, no DOM). The same tree is used for the built-in index (search2.js)
// and for books added by the administrator (worker/books.js turns it into SQLite FTS5).
//
//   a b            plain words (ordinary search, ranked: this file is not used unless an operator is present)
//   a AND b  a & b both words in the same passage
//   a OR b         either word
//   NOT b  -b      the word must be absent
//   "a b"          exact phrase: the words next to each other, in this order
//   devot*         prefix: every word that starts with these letters
//   NEAR(a b, 10)  the two words with at most 10 other words between them
//   ( ... )        grouping
//
// Operators AND / OR / NOT must be written in capitals (so "and" and "not" stay ordinary words).
// Inside an operator query, words written side by side mean AND.
//
// Tree (raw words, not yet normalised):
//   {t:"term", w, p}  {t:"phrase", ws}  {t:"near", ws, n}  {t:"and"|"or", c:[...]}  {t:"not", c:[node]}

const OPS = new Set(["AND", "OR", "NOT"]);

export function isExplicit(raw) {
  const s = String(raw || "").replace(/[“”„‟«»]/g, '"');
  return /(^|[\s(])(AND|OR|NOT)(?=[\s(]|$)/.test(s) || /&/.test(s) || /"/.test(s) || /[()]/.test(s)
    || /NEAR\s*\(/.test(s) || /(^|[\s(])-[^\s-]/.test(s) || /[\p{L}\p{N}]\*/u.test(s);
}

function tokenize(raw) {
  const s = String(raw || "").replace(/[“”„‟«»]/g, '"').replace(/[‘’]/g, "'");
  const out = []; let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === '"') {
      let j = s.indexOf('"', i + 1); const unterminated = j < 0; if (unterminated) j = s.length;
      out.push({ k: "phrase", v: s.slice(i + 1, j) }); i = j + 1; continue;
    }
    if (c === "(" || c === ")") { out.push({ k: c }); i++; continue; }
    if (c === "&") { out.push({ k: "op", v: "AND" }); i += s[i + 1] === "&" ? 2 : 1; continue; }
    const m = s.slice(i).match(/^NEAR\s*\(([^()]*)\)/);
    if (m && (i === 0 || /[\s(]/.test(s[i - 1]))) {
      const inner = m[1], cm = inner.lastIndexOf(",");
      const words = (cm >= 0 ? inner.slice(0, cm) : inner).replace(/"/g, " ").split(/\s+/).filter(Boolean);
      const n = cm >= 0 ? parseInt(inner.slice(cm + 1), 10) : 10;
      out.push({ k: "near", ws: words, n: Number.isFinite(n) ? n : 10, bad: cm >= 0 && !Number.isFinite(n) }); i += m[0].length; continue;
    }
    if (c === "-" && (i === 0 || /[\s(]/.test(s[i - 1])) && i + 1 < s.length && !/[\s-]/.test(s[i + 1])) { out.push({ k: "op", v: "NOT" }); i++; continue; }
    let j = i; while (j < s.length && !/[\s()"&]/.test(s[j])) j++;
    const w = s.slice(i, j); i = j;
    if (OPS.has(w)) out.push({ k: "op", v: w }); else out.push({ k: "word", v: w });
  }
  return out;
}

const clean = w => w.replace(/^[^\p{L}\p{N}*]+|[^\p{L}\p{N}*]+$/gu, "");
const wordsOf = t => t.split(/\s+/).map(clean).filter(x => x && x !== "*");

export function parse(raw) {
  const tk = tokenize(raw); let p = 0, err = "";
  const peek = () => tk[p];
  const primary = () => {
    const t = tk[p]; if (!t) return null;
    if (t.k === "(") {
      p++; const e = orExpr();
      if (peek()?.k === ")") p++; else err = err || "A bracket “(” is not closed.";
      return e;
    }
    if (t.k === ")") { err = err || "A closing bracket “)” has no opening bracket."; p++; return null; }
    if (t.k === "phrase") { p++; const ws = wordsOf(t.v); return ws.length > 1 ? { t: "phrase", ws } : ws.length ? { t: "term", w: ws[0] } : null; }
    if (t.k === "near") {
      p++;
      if (t.ws.length < 2) { err = err || "NEAR needs at least two words, for example NEAR(chanting attention, 10)."; return t.ws.length ? { t: "term", w: clean(t.ws[0]) } : null; }
      if (t.bad) err = err || "In NEAR(words, number) the number must be a whole number.";
      if (t.ws.length > 2) { err = err || "NEAR takes exactly two words, for example NEAR(chanting attention, 10). To relate more words, join several: NEAR(a b, 10) AND NEAR(b c, 10)."; return null; }
      return { t: "near", ws: t.ws.map(clean).filter(Boolean), n: Math.max(1, Math.min(100, t.n)) };
    }
    if (t.k === "word") {
      p++; const star = t.v.endsWith("*"), w = clean(t.v.replace(/\*+$/, ""));
      if (!w) return null;
      return { t: "term", w, p: star };
    }
    return null;
  };
  const unary = () => {
    const t = peek();
    if (t && t.k === "op" && t.v === "NOT") {
      p++; const x = unary();
      if (!x) { err = err || "NOT needs a word after it."; return null; }
      return { t: "not", c: [x] };
    }
    return primary();
  };
  const andExpr = () => {
    const kids = []; let x = unary(); if (x) kids.push(x);
    for (;;) {
      const t = peek();
      if (!t || t.k === ")" || (t.k === "op" && t.v === "OR")) break;
      if (t.k === "op" && t.v === "AND") { p++; const y = unary(); if (y) kids.push(y); else err = err || "AND needs a word after it."; continue; }
      const before = p, y = unary(); if (y) kids.push(y); if (p === before) p++;
    }
    return kids.length === 0 ? null : kids.length === 1 ? kids[0] : { t: "and", c: kids };
  };
  function orExpr() {
    const kids = []; let x = andExpr(); if (x) kids.push(x); else if (peek()?.k === "op" && peek().v === "OR") err = err || "OR needs a word before it.";
    while (peek()?.k === "op" && peek().v === "OR") {
      p++; const y = andExpr(); if (y) kids.push(y); else err = err || "OR needs a word after it.";
    }
    return kids.length === 0 ? null : kids.length === 1 ? kids[0] : { t: "or", c: kids };
  }
  let ast = orExpr();
  while (p < tk.length) { if (tk[p].k === ")") err = err || "A closing bracket “)” has no opening bracket."; p++; }
  if (ast && ast.t === "not") err = err || "NOT needs a word to search for as well, for example: japa NOT maya.";
  if (ast && positives(ast) === 0) { err = err || "NOT needs a word to search for as well, for example: japa NOT maya."; }
  return { ast, error: err };
}
// number of non-negated words a node needs; a query with none cannot be answered
function positives(n) {
  if (!n) return 0;
  if (n.t === "term" || n.t === "phrase" || n.t === "near") return 1;
  if (n.t === "not") return 0;
  if (n.t === "and") return n.c.reduce((a, k) => a + positives(k), 0);
  return n.c.every(k => positives(k) > 0) ? 1 : 0;
}

// ---------------------------------------------------------------- back to text (for the search bar / share links)
export function astToString(n) {
  if (!n) return "";
  switch (n.t) {
    case "term": return n.w + (n.p ? "*" : "");
    case "phrase": return `"${n.ws.join(" ")}"`;
    case "near": return `NEAR(${n.ws.join(" ")}, ${n.n})`;
    case "not": { const k = n.c[0]; return "NOT " + (k.t === "and" || k.t === "or" ? "(" + astToString(k) + ")" : astToString(k)); }
    case "and": return n.c.map(k => (k.t === "or" ? "(" + astToString(k) + ")" : astToString(k))).join(" AND ");
    case "or": return n.c.map(k => astToString(k)).join(" OR ");     // AND binds tighter than OR: no brackets needed
  }
  return "";
}

// ---------------------------------------------------------------- Advanced Search fields -> one query text
export function fromAdvanced({ all = "", any = "", exact = "", none = "", main = "" }) {
  const w = s => String(s || "").replace(/["“”()&]/g, " ").split(/\s+/).map(clean).filter(Boolean);
  const parts = [];
  if (main.trim()) parts.push(isExplicit(main) ? "(" + main.trim() + ")" : w(main).join(" AND "));
  const a = w(all); if (a.length) parts.push(a.join(" AND "));
  const o = w(any); if (o.length) parts.push(o.length > 1 ? "(" + o.join(" OR ") + ")" : o[0]);
  const e = w(exact); if (e.length) parts.push(e.length > 1 ? `"${e.join(" ")}"` : e[0]);
  let q = parts.join(" AND ");
  const x = w(none); if (x.length) q += (q ? " " : "") + x.map(t => "NOT " + t).join(" ");
  return q;
}

// every plain word of the tree, in order (used for highlighting)
export function leaves(n, out = []) {
  if (!n) return out;
  if (n.t === "term") out.push({ w: n.w, p: !!n.p });
  else if (n.t === "phrase" || n.t === "near") n.ws.forEach(w => out.push({ w, p: false }));
  else if (n.t !== "not") n.c.forEach(k => leaves(k, out));
  return out;
}
