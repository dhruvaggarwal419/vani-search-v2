// Books added by the administrator: storage, contents index (TOC), tags, review, and search (SQLite FTS5 in D1).
// Shared by both sites (copy kept identical in vani-search-v2/worker/books.js).

const GRP_RE = /^[\p{L}\p{M}\p{N} &'().,-]{2,40}$/u;
export { GRP_RE };

// ---------------------------------------------------------------- schema (migrates old databases by itself)
let ready = null;
export function ensureSchema(db) {
  if (!ready) ready = migrate(db).catch(e => { ready = null; throw e; });
  return ready;
}
async function migrate(db) {
  const has = (await db.prepare("PRAGMA table_info(bpages)").all()).results.map(r => r.name);
  if (!has.length) return;             // tables not created yet (schema_books.sql not applied): nothing to migrate
  if (has.includes("ptag")) return;
  await db.batch([
    db.prepare("ALTER TABLE bpages ADD COLUMN ptag TEXT"),
    db.prepare("ALTER TABLE bpages ADD COLUMN label TEXT"),          // printed page number (arabic / roman) of the PDF page `page`
    db.prepare("ALTER TABLE bpages ADD COLUMN pend INTEGER"),        // last PDF page held by this passage when two pages were joined
    db.prepare("ALTER TABLE bpages ADD COLUMN conf REAL"),           // OCR confidence 0-100 (null = text came from the PDF)
    db.prepare("ALTER TABLE bpages ADD COLUMN flag INTEGER NOT NULL DEFAULT 0"),   // 1 = needs admin review
    db.prepare("ALTER TABLE books ADD COLUMN offs INTEGER"),
    db.prepare("ALTER TABLE books ADD COLUMN ocr INTEGER NOT NULL DEFAULT 0"),
    db.prepare("ALTER TABLE books ADD COLUMN toc_src TEXT"),
    db.prepare(`CREATE TABLE IF NOT EXISTS btoc (id INTEGER PRIMARY KEY AUTOINCREMENT, book INTEGER NOT NULL, ord INTEGER NOT NULL,
      lvl INTEGER NOT NULL DEFAULT 0, title TEXT NOT NULL, pdfpage INTEGER, label TEXT, src TEXT, conf REAL, flag INTEGER NOT NULL DEFAULT 0)`),
    db.prepare("CREATE INDEX IF NOT EXISTS btoc_book ON btoc(book, ord)"),
    db.prepare("DROP TRIGGER IF EXISTS bpages_ai"), db.prepare("DROP TRIGGER IF EXISTS bpages_ad"), db.prepare("DROP TABLE IF EXISTS bpages_fts"),
    db.prepare(`CREATE VIRTUAL TABLE bpages_fts USING fts5(text, h, ptag, content='bpages', content_rowid='id', tokenize='unicode61 remove_diacritics 2')`),
    db.prepare(`CREATE TRIGGER bpages_ai AFTER INSERT ON bpages BEGIN INSERT INTO bpages_fts(rowid, text, h, ptag) VALUES (new.id, new.text, new.h, new.ptag); END`),
    db.prepare(`CREATE TRIGGER bpages_ad AFTER DELETE ON bpages BEGIN INSERT INTO bpages_fts(bpages_fts, rowid, text, h, ptag) VALUES ('delete', old.id, old.text, old.h, old.ptag); END`),
    db.prepare(`CREATE TRIGGER bpages_au AFTER UPDATE OF text, h, ptag ON bpages BEGIN
      INSERT INTO bpages_fts(bpages_fts, rowid, text, h, ptag) VALUES ('delete', old.id, old.text, old.h, old.ptag);
      INSERT INTO bpages_fts(rowid, text, h, ptag) VALUES (new.id, new.text, new.h, new.ptag); END`),
    db.prepare("INSERT INTO bpages_fts(bpages_fts) VALUES ('rebuild')"),
  ]);
}

// ---------------------------------------------------------------- query tree -> FTS5 (strict: nothing is relaxed)
// node: {t:"term", a:[alternative spellings], p:1 for prefix} | {t:"phrase", w:[[alts],[alts]...]} | {t:"near", w:[[alts]...], n}
//       {t:"and"|"or", c:[nodes]} | {t:"not", c:[node]}
const TOK = /^[\p{L}\p{N}]{1,40}$/u;
const q1 = s => `"${s}"`;
function alts(a) {
  if (!Array.isArray(a) || !a.length || a.length > 14) throw new Error("bad word");
  const o = a.map(x => String(x).normalize("NFC")); if (o.some(x => !TOK.test(x))) throw new Error("bad word");
  return o;
}
function product(ws, cap = 64) {
  let out = [[]];
  for (const w of ws) { const nx = []; for (const p of out) for (const a of alts(w)) { nx.push([...p, a]); if (nx.length > cap) throw new Error("query too complex"); } out = nx; }
  return out;
}
export function ftsFromAst(node, st = { n: 0 }, depth = 0) {
  if (!node || typeof node !== "object" || depth > 8 || ++st.n > 80) throw new Error("query too complex");
  switch (node.t) {
    case "term": {
      const a = alts(node.a);
      if (node.p) return "(" + a.map(x => `${q1(x)} *`).join(" OR ") + ")";
      return a.length > 1 ? "(" + a.map(q1).join(" OR ") + ")" : q1(a[0]);
    }
    case "phrase": {
      if (!Array.isArray(node.w) || node.w.length < 2 || node.w.length > 12) throw new Error("bad phrase");
      const c = product(node.w).map(p => q1(p.join(" ")));
      return c.length > 1 ? "(" + c.join(" OR ") + ")" : c[0];
    }
    case "near": {
      const n = Math.max(1, Math.min(100, Math.floor(+node.n) || 10));
      if (!Array.isArray(node.w) || node.w.length < 2 || node.w.length > 6) throw new Error("bad NEAR");
      const c = product(node.w).map(p => `NEAR(${p.map(q1).join(" ")}, ${n})`);
      return c.length > 1 ? "(" + c.join(" OR ") + ")" : c[0];
    }
    case "and": {
      const kids = Array.isArray(node.c) ? node.c : [];
      const pos = kids.filter(k => k.t !== "not"), neg = kids.filter(k => k.t === "not");
      if (!pos.length) throw new Error("NOT needs a word to search for first");
      let s = pos.length > 1 ? "(" + pos.map(k => ftsFromAst(k, st, depth + 1)).join(" AND ") + ")" : ftsFromAst(pos[0], st, depth + 1);
      if (neg.length) s = `(${s} NOT (${neg.map(k => ftsFromAst(k.c[0], st, depth + 1)).join(" OR ")}))`;
      return s;
    }
    case "or": {
      const kids = Array.isArray(node.c) ? node.c : [];
      if (!kids.length || kids.some(k => k.t === "not")) throw new Error("NOT cannot be used inside OR on its own");
      return kids.length > 1 ? "(" + kids.map(k => ftsFromAst(k, st, depth + 1)).join(" OR ") + ")" : ftsFromAst(kids[0], st, depth + 1);
    }
    case "not": throw new Error("NOT needs a word to search for first");
  }
  throw new Error("bad query");
}

// runs of equal tags on consecutive PDF pages -> [{from, to, tags}]
function tagRuns(rows) {
  const out = [];
  for (const r of rows) {
    if (!r.ptag) continue;
    const last = out[out.length - 1];
    if (last && last.tags === r.ptag && r.page <= last.to + 2) last.to = r.pend || r.page; else out.push({ from: r.page, to: r.pend || r.page, tags: r.ptag });
  }
  return out;
}

// ---------------------------------------------------------------- public routes
export async function publicRoutes({ p, req, url, db, json, clip }) {
  let m;
  if (!(p === "/api/books" || p === "/api/xsearch" || p === "/api/xsearch2" || /^\/api\/x(book|page)\/\d+$/.test(p))) return null;
  await ensureSchema(db);
  if (p === "/api/books" && req.method === "GET") {
    const { results } = await db.prepare("SELECT id, name, grp, src, author, npages FROM books WHERE status='ready' ORDER BY grp, name").all();
    return json({ books: results });
  }
  if ((m = p.match(/^\/api\/xbook\/(\d+)$/))) {
    const b = await db.prepare("SELECT id, name, grp, src, author, npages, offs, ocr, toc_src FROM books WHERE id=? AND status='ready'").bind(+m[1]).first();
    if (!b) return json({ error: "not found" }, 404);
    const [pg, toc] = await Promise.all([
      db.prepare("SELECT id, page, pend, label, h, ptag FROM bpages WHERE book=? ORDER BY page").bind(b.id).all(),
      db.prepare("SELECT id, ord, lvl, title, pdfpage, label FROM btoc WHERE book=? ORDER BY ord").bind(b.id).all()]);
    // each contents entry points at the passage that holds its PDF page
    const starts = pg.results.map(r => [r.page, r.id]);
    const find = n => { let id = null; for (const [pp, i] of starts) { if (pp <= n) id = i; else break; } return id ?? (starts[0] && starts[0][1]); };
    const t = toc.results.map(e => ({ ...e, page_id: e.pdfpage ? find(e.pdfpage) : null }));
    return json({ book: b, pages: pg.results.map(({ ptag, ...r }) => r), toc: t, tags: tagRuns(pg.results) });
  }
  if ((m = p.match(/^\/api\/xpage\/(\d+)$/))) {
    const pg = await db.prepare("SELECT p.id, p.book, p.page, p.pend, p.label, p.h, p.text, p.ptag, p.conf, b.name, b.grp, b.src, b.author, b.offs FROM bpages p JOIN books b ON b.id=p.book WHERE p.id=?").bind(+m[1]).first();
    if (!pg) return json({ error: "not found" }, 404);
    const prev = await db.prepare("SELECT id, page, label FROM bpages WHERE book=? AND page<? ORDER BY page DESC LIMIT 1").bind(pg.book, pg.page).first();
    const next = await db.prepare("SELECT id, page, label FROM bpages WHERE book=? AND page>? ORDER BY page LIMIT 1").bind(pg.book, pg.page).first();
    return json({ page: pg, prev, next });
  }
  if (p === "/api/xsearch" && req.method === "GET") {
    // q = groups of already-normalised words: "lust lusty kama|anger krodha" -> (lust OR lusty OR kama) AND (anger OR krodha)
    const groups = clip(url.searchParams.get("q"), 600).split("|")
      .map(g => g.split(/\s+/).filter(t => /^[a-z0-9]{2,40}$/.test(t)).slice(0, 12)).filter(g => g.length).slice(0, 8);
    if (!groups.length) return json({ hits: [] });
    const match = groups.map(g => "(" + g.map(t => `"${t}"`).join(" OR ") + ")").join(" AND ");
    const grps = clip(url.searchParams.get("grp"), 400).split(",").map(x => x.trim()).filter(Boolean).slice(0, 12);   // one or more categories
    return json({ hits: await ftsRun(db, match, { grps }) });
  }
  if (p === "/api/xsearch2" && req.method === "POST") {
    // strict search: explicit AND / OR / NOT / "phrase" / NEAR / prefix*  (nothing is relaxed), or a broad OR list for long questions
    const b = await req.json().catch(() => ({}));
    let match;
    try {
      if (b.mode === "groups") {              // ordinary query: (a OR b) AND (c OR d), as before, now with book / author filters
        const gs = (Array.isArray(b.groups) ? b.groups : []).slice(0, 8).map(g => alts(g));
        if (!gs.length) return json({ hits: [] });
        match = gs.map(g => g.length > 1 ? "(" + g.map(q1).join(" OR ") + ")" : q1(g[0])).join(" AND ");
      } else if (b.mode === "any") {                 // long question: passages holding any of these keyword groups, ranked by the browser
        const gs = (Array.isArray(b.groups) ? b.groups : []).slice(0, 40).map(g => alts(g));
        if (!gs.length) return json({ hits: [] });
        match = gs.map(g => g.length > 1 ? "(" + g.map(q1).join(" OR ") + ")" : q1(g[0])).join(" OR ");
      } else match = ftsFromAst(b.ast);
    } catch (e) { return json({ error: String(e.message || e), hits: [] }, 400); }
    const grps = (Array.isArray(b.grps) ? b.grps : []).map(x => clip(x, 40)).filter(Boolean).slice(0, 12);
    const bookIds = (Array.isArray(b.books) ? b.books : []).map(Number).filter(Number.isInteger).slice(0, 50);
    return json({ hits: await ftsRun(db, match, { grps, bookIds, author: clip(b.author, 100), text: b.mode === "any", limit: b.ast ? 300 : b.mode === "any" ? 60 : 40 }) });
  }
  return null;
}
async function ftsRun(db, match, { grps = [], bookIds = [], author = "", text = false, limit = 40 }) {
  const where = [], bind = [match];
  if (grps.length) { where.push(`b.grp IN (${grps.map(() => "?").join(",")})`); bind.push(...grps); }
  if (bookIds.length) { where.push(`b.id IN (${bookIds.map(() => "?").join(",")})`); bind.push(...bookIds); }
  if (author) { where.push("b.author LIKE ?"); bind.push("%" + author.replace(/[%_]/g, "") + "%"); }
  const { results } = await db.prepare(
    `SELECT p.id, p.book, p.page, p.label, p.h, p.ptag, b.name, b.grp, b.author,
            snippet(bpages_fts, 0, '[[', ']]', ' … ', 28) snip, bm25(bpages_fts, 1.0, 1.6, 1.4) score ${text ? ", substr(p.text, 1, 4000) text" : ""}
     FROM bpages_fts JOIN bpages p ON p.id = bpages_fts.rowid JOIN books b ON b.id = p.book
     WHERE bpages_fts MATCH ? AND b.status='ready' ${where.length ? "AND " + where.join(" AND ") : ""} ORDER BY score LIMIT ${limit}`).bind(...bind).all();
  return results;
}

// ---------------------------------------------------------------- admin routes (caller has already checked the login)
const rowsOf = (pages, book, stmt) => pages.filter(x => typeof x.text === "string" && x.text.trim().length > 20).map(x =>
  stmt.bind(book, Number(x.page) || 0, String(x.h || "").slice(0, 200), x.text.slice(0, 60000), x.ptag ? String(x.ptag).slice(0, 600) : null,
    x.label ? String(x.label).slice(0, 20) : null, Number(x.pend) || null, x.conf == null ? null : Number(x.conf), x.flag ? 1 : 0));
const PAGE_INSERT = "INSERT INTO bpages (book, page, h, text, ptag, label, pend, conf, flag) VALUES (?,?,?,?,?,?,?,?,?)";

// one request writes at most 40 contents entries; the first request of a series says replace:true (clears the old list)
async function saveToc(db, book, toc, start, replace) {
  const clean = (Array.isArray(toc) ? toc : []).slice(0, 40).filter(e => e && typeof e.title === "string" && e.title.trim());
  const ins = db.prepare("INSERT INTO btoc (book, ord, lvl, title, pdfpage, label, src, conf, flag) VALUES (?,?,?,?,?,?,?,?,?)");
  const st = clean.map((e, k) => ins.bind(book, (Number(start) || 0) + k, Math.max(0, Math.min(5, +e.lvl || 0)), e.title.trim().slice(0, 200),
    Number.isInteger(+e.pdfpage) ? +e.pdfpage : null, e.label ? String(e.label).slice(0, 20) : null, String(e.src || "").slice(0, 20), e.conf == null ? null : +e.conf, e.flag ? 1 : 0));
  if (replace) st.unshift(db.prepare("DELETE FROM btoc WHERE book=?").bind(book));
  if (st.length) await db.batch(st);
  return clean.length;
}
// keep entries in page order and every page's heading in step with the contents list: two statements, whatever the size of the book
async function syncToc(db, book) {
  await db.batch([
    db.prepare(`UPDATE btoc SET ord = (SELECT COUNT(*) FROM btoc o WHERE o.book = btoc.book AND (COALESCE(o.pdfpage,0) < COALESCE(btoc.pdfpage,0) OR (COALESCE(o.pdfpage,0) = COALESCE(btoc.pdfpage,0) AND (o.lvl < btoc.lvl OR (o.lvl = btoc.lvl AND o.id < btoc.id))))) WHERE book = ?`).bind(book),
    db.prepare(`UPDATE bpages SET h = COALESCE((SELECT t.title FROM btoc t WHERE t.book = bpages.book AND t.pdfpage IS NOT NULL AND t.pdfpage <= bpages.page ORDER BY t.pdfpage DESC, t.lvl DESC, t.id DESC LIMIT 1), '') WHERE book = ?`).bind(book),
  ]);
}

export async function adminRoutes({ p, req, url, db, json, clip }) {
  if (!/^\/api\/admin\/(books?|page|toc|tags)/.test(p)) return null;
  await ensureSchema(db);
  const b = req.method === "POST" ? await req.json().catch(() => ({})) : {};
  if (p === "/api/admin/books") {
    const { results } = await db.prepare(`SELECT id, created, name, grp, src, author, npages, status, ocr, toc_src,
      (SELECT COUNT(*) FROM btoc t WHERE t.book=books.id) ntoc, (SELECT COUNT(*) FROM bpages q WHERE q.book=books.id AND q.flag=1) nflag,
      (SELECT COUNT(*) FROM btoc t WHERE t.book=books.id AND t.flag=1) ntocflag,
      (SELECT COUNT(*) FROM bpages q WHERE q.book=books.id AND q.ptag IS NOT NULL AND q.ptag<>'') ntag FROM books ORDER BY id DESC`).all();
    return json({ books: results });
  }
  if (p === "/api/admin/book" && req.method === "POST") {
    const grp = clip(b.grp, 40) || "Books";
    if (!GRP_RE.test(grp)) return json({ error: "Category: 2–40 letters." }, 400);
    if (clip(b.name, 200).length < 2) return json({ error: "book name needed" }, 400);
    const r = await db.prepare("INSERT INTO books (name, grp, src, author, ocr) VALUES (?,?,?,?,?) RETURNING id")
      .bind(clip(b.name, 200), grp, clip(b.src, 500), clip(b.author, 200), b.ocr ? 1 : 0).first();
    return json({ id: r.id });
  }
  if (p === "/api/admin/book/pages" && req.method === "POST") {
    const book = Number(b.book), pages = Array.isArray(b.pages) ? b.pages.slice(0, 40) : [];
    // pages already stored (an earlier try of this same request, or an upload being resumed) are skipped
    const nums = pages.map(x => Number(x.page) || 0);
    const have = new Set();
    if (nums.length) { const q = await db.prepare(`SELECT page FROM bpages WHERE book=? AND page IN (${nums.map(() => "?").join(",")})`).bind(book, ...nums).all(); q.results.forEach(r => have.add(r.page)); }
    const rows = rowsOf(pages.filter((x, i) => !have.has(nums[i])), book, db.prepare(PAGE_INSERT));
    if (rows.length) await db.batch(rows);
    return json({ ok: true, added: rows.length, skipped: pages.length - rows.length });
  }
  if (p === "/api/admin/book/progress" && req.method === "GET") {       // which PDF pages are stored (to resume an upload)
    const { results } = await db.prepare("SELECT page FROM bpages WHERE book=? ORDER BY page").bind(+url.searchParams.get("book")).all();
    return json({ pages: results.map(r => r.page) });
  }
  if (p === "/api/admin/book/pagetext" && req.method === "GET") {       // stored text, 30 passages at a time (the browser re-indexes a book itself)
    const { results } = await db.prepare("SELECT id, page, pend, text FROM bpages WHERE book=? AND page>? ORDER BY page LIMIT 30").bind(+url.searchParams.get("book"), +url.searchParams.get("after") || 0).all();
    return json({ pages: results });
  }
  if (p === "/api/admin/book/toc" && req.method === "POST") {      // a contents list arrives in pieces of <= 40 entries
    const book = +b.book, n = await saveToc(db, book, b.toc, b.start, !!b.replace);
    if (b.final || b.replace) await db.prepare("UPDATE books SET offs=COALESCE(?, offs), toc_src=? WHERE id=?").bind(Number.isInteger(+b.offs) ? +b.offs : null, clip(b.source, 40), book).run();
    if (b.final) await syncToc(db, book);
    return json({ ok: true, toc: n });
  }
  if (p === "/api/admin/book/done" && req.method === "POST") {
    await db.prepare("UPDATE books SET status='ready', npages=(SELECT COUNT(*) FROM bpages WHERE book=?) WHERE id=?").bind(+b.book, +b.book).run();
    return json({ ok: true });
  }
  if (p === "/api/admin/book/delete" && req.method === "POST") {
    await db.batch([db.prepare("DELETE FROM bpages WHERE book=?").bind(+b.book), db.prepare("DELETE FROM btoc WHERE book=?").bind(+b.book), db.prepare("DELETE FROM books WHERE id=?").bind(+b.book)]);
    return json({ ok: true });
  }
  if (p === "/api/admin/book/apply" && req.method === "POST") {
    // re-read from the original PDF (done in the browser): new contents list + printed page numbers + tags, text left as it is
    const book = +b.book, rows = Array.isArray(b.rows) ? b.rows.slice(0, 40) : [];
    const upd = db.prepare("UPDATE bpages SET label=?, h=?, ptag=? WHERE book=? AND page=?");
    if (rows.length) await db.batch(rows.map(r => upd.bind(r.label ? String(r.label).slice(0, 20) : null, String(r.h || "").slice(0, 200), r.ptag ? String(r.ptag).slice(0, 600) : null, book, +r.page)));
    return json({ ok: true, rows: rows.length });
  }
  if (p === "/api/admin/book/review" && req.method === "GET") {
    const book = +url.searchParams.get("book");
    const [pages, toc, tg] = await Promise.all([
      db.prepare("SELECT id, page, label, conf, flag, substr(text,1,300) snip FROM bpages WHERE book=? AND (flag=1 OR (conf IS NOT NULL AND conf<75)) ORDER BY page LIMIT 300").bind(book).all(),
      db.prepare("SELECT id, ord, lvl, title, pdfpage, label, src, conf, flag FROM btoc WHERE book=? ORDER BY ord").bind(book).all(),
      db.prepare("SELECT page, pend, ptag FROM bpages WHERE book=? ORDER BY page").bind(book).all()]);
    return json({ pages: pages.results, toc: toc.results, tags: tagRuns(tg.results) });
  }
  if (p === "/api/admin/page" && req.method === "GET") {
    const r = await db.prepare("SELECT id, book, page, label, text, conf, flag FROM bpages WHERE id=?").bind(+url.searchParams.get("id")).first();
    return json({ page: r });
  }
  if (p === "/api/admin/page/edit" && req.method === "POST") {
    // correct OCR text; the search index follows at once (trigger)
    const t = typeof b.text === "string" ? b.text.slice(0, 60000) : null;
    if (!t || t.trim().length < 2) return json({ error: "text needed" }, 400);
    await db.prepare("UPDATE bpages SET text=?, flag=0, conf=CASE WHEN conf IS NULL THEN NULL ELSE 100 END WHERE id=?").bind(t, +b.id).run();
    return json({ ok: true });
  }
  if (p === "/api/admin/toc/edit" && req.method === "POST") {
    const book = +b.book;
    if (b.action === "delete") await db.prepare("DELETE FROM btoc WHERE id=? AND book=?").bind(+b.id, book).run();
    else if (b.action === "add") {
      const mx = await db.prepare("SELECT COALESCE(MAX(ord),-1)+1 n FROM btoc WHERE book=?").bind(book).first();
      await db.prepare("INSERT INTO btoc (book, ord, lvl, title, pdfpage, src, conf, flag) VALUES (?,?,?,?,?,'admin',1,0)").bind(book, mx.n, Math.max(0, Math.min(5, +b.lvl || 0)), clip(b.title, 200), +b.pdfpage || null).run();
    } else await db.prepare("UPDATE btoc SET title=?, pdfpage=?, lvl=?, flag=0, conf=1, src='admin' WHERE id=? AND book=?").bind(clip(b.title, 200), +b.pdfpage || null, Math.max(0, Math.min(5, +b.lvl || 0)), +b.id, book).run();
    await syncToc(db, book);
    return json({ ok: true });
  }
  if (p === "/api/admin/tags/edit" && req.method === "POST") {
    // tags of one article = every passage from `from` to `to` (PDF page numbers); empty list clears them
    const tags = (Array.isArray(b.tags) ? b.tags : String(b.tags || "").split(/[,;\n]/)).map(x => String(x).trim().replace(/\s+/g, " ")).filter(x => x && x.length <= 45).slice(0, 25);
    const v = tags.length ? [...new Set(tags)].join(", ") : null;
    await db.prepare("UPDATE bpages SET ptag=? WHERE book=? AND page>=? AND page<=?").bind(v, +b.book, +b.from, +b.to).run();
    return json({ ok: true, tags: v });
  }
  return null;
}
