// Admin "Books" tab: add a book (text PDF, scanned / mixed PDF with OCR, or .txt), build its contents index, labels and tags,
// and review what was uncertain. Shared by both sites (copy kept identical in vani-search-v2/site/adminbooks.js).
import { indexBook, fold } from "./bookindex.js?v=56b713ad";

const PDFJS = "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js";
const PDFJS_WORKER = "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";
const TESS = "https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js";

// ---------------------------------------------------------------- text cleaning (old Balaram font, page furniture)
const BAL = { "ä": "ā", "Ä": "Ā", "é": "ī", "É": "Ī", "ü": "ū", "Ü": "Ū", "å": "ṛ", "Å": "Ṛ", "è": "ṝ", "ì": "ṅ", "Ì": "Ṅ", "ï": "ñ", "Ï": "Ñ", "ö": "ṭ", "Ö": "Ṭ",
  "ò": "ḍ", "Ò": "Ḍ", "ë": "ṇ", "Ë": "Ṇ", "ç": "ś", "Ç": "Ś", "ñ": "ṣ", "Ñ": "Ṣ", "à": "ṁ", "À": "Ṁ", "ù": "ḥ", "Ù": "Ḥ", "ÿ": "ḷ" };
export const isBalaram = t => (t.match(/[äéüåñëçàù]/g) || []).length > 20 && (t.match(/[āīūṛṣṇśṁḥ]/g) || []).length < 5;
export const debal = t => t.replace(/[äÄéÉüÜåÅèìÌïÏöÖòÒëËçÇñÑàÀùÙÿ]/g, c => BAL[c]);
function garbledLine(line) {
  const ws = line.split(/\s+/).filter(Boolean);
  if (ws.length < 2) return false;
  return ws.filter(w => /[a-z][A-Z]/.test(w) || /[$"{}+@#\\<>~^]/.test(w) || /aA|Ae|aE|\)\)/.test(w)).length / ws.length >= 0.34;
}
// joins lines that belong to one paragraph; short verse lines and headings keep their own line
function reflow(text, keepGarbled) {
  let ls = text.split("\n").map(s => s.trim()).filter(Boolean);
  if (!keepGarbled) ls = ls.filter(l => !garbledLine(l));
  const out = [];
  for (const l of ls) {
    const prev = out[out.length - 1];
    if (prev && !/[.!?:;”"’)\]|॥।]$/.test(prev) && prev.length > 45 && l.length > 20 && !/^(chapter|canto|text|part|section|verse|अध्याय)\b/i.test(l)) out[out.length - 1] = prev + (prev.endsWith("-") ? "" : " ") + l;
    else out.push(l);
  }
  return out.join("\n");
}

const loadScript = src => new Promise((ok, bad) => { const s = document.createElement("script"); s.src = src; s.onload = ok; s.onerror = () => bad(new Error("Could not load " + src)); document.head.appendChild(s); });

// ---------------------------------------------------------------- reading a PDF
const PUA = /[-�]/g;
// is the text layer of a page missing (short) or unusable (broken)? A short page is only sent to OCR when it also shows a picture:
// a title page or a copyright page with three real lines needs no OCR.
export function textQuality(text) {
  const letters = (text.match(/\p{L}/gu) || []).length;
  const pua = (text.match(PUA) || []).length / Math.max(1, text.length) > 0.02;           // glyphs without a Unicode value
  const odd = (text.match(/[^\p{L}\p{N}\p{M}\s.,;:'"“”‘’()\-–—!?\/।॥]/gu) || []).length / Math.max(1, text.length) > 0.3;
  return { short: letters < 40, broken: (pua || odd) && text.length > 20 };
}
export const needsOcr = (text, hasImg) => { const q = textQuality(text); return q.broken || (q.short && hasImg); };
async function pageHasImages(page) {
  try {
    const ops = await page.getOperatorList(), O = pdfjsLib.OPS, img = new Set([O.paintImageXObject, O.paintInlineImageXObject, O.paintJpegXObject, O.paintImageMaskXObject, O.paintImageXObjectRepeat].filter(x => x != null));
    return ops.fnArray.some(f => img.has(f));
  } catch { return true; }                       // cannot tell: treat as scanned
}
async function openPdf(file) {
  if (!window.pdfjsLib) await loadScript(PDFJS);
  pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER;
  return pdfjsLib.getDocument({ data: await file.arrayBuffer() }).promise;
}
// text of one page + the lines drawn noticeably bigger than the body text (chapter titles)
async function pageText(page) {
  const tc = await page.getTextContent();
  const rows = []; let cur = null;
  for (const it of tc.items) {
    if (!it.str && !it.hasEOL) continue;
    const y = Math.round(it.transform[5]), h = Math.abs(it.transform[3]) || it.height || 0;
    if (!cur || Math.abs(cur.y - y) > 2) { cur = { y, h: 0, s: "" }; rows.push(cur); }
    cur.s += it.str; cur.h = Math.max(cur.h, h);
  }
  const hs = rows.map(r => r.h).filter(Boolean).sort((a, b) => a - b), med = hs[Math.floor(hs.length / 2)] || 0;
  const big = rows.filter(r => med && r.h >= med * 1.25 && r.s.trim().length > 2 && r.s.trim().length <= 90).map(r => r.s.trim());
  return { text: rows.map(r => r.s).join("\n"), big };
}
async function outlineOf(pdf) {
  try {
    const ol = await pdf.getOutline(); if (!ol) return [];
    const out = [];
    const walk = async (items, lvl) => {
      for (const it of items) {
        let idx = null;
        try {
          let dest = it.dest; if (typeof dest === "string") dest = await pdf.getDestination(dest);
          if (Array.isArray(dest)) idx = typeof dest[0] === "object" ? await pdf.getPageIndex(dest[0]) : dest[0];
        } catch {}
        if (it.title && idx != null) out.push({ title: it.title.replace(/\s+/g, " ").trim(), lvl: Math.min(lvl, 4), pdfpage: idx + 1 });
        if (it.items?.length) await walk(it.items, lvl + 1);
      }
    };
    await walk(ol, 0); return out;
  } catch { return []; }
}

// ---------------------------------------------------------------- OCR (in the browser, English + Hindi + Sanskrit)
let tessWorker = null, tessLangs = "";
async function ocrWorker(langs, onLog) {
  if (tessWorker && tessLangs === langs) return tessWorker;
  if (!window.Tesseract) await loadScript(TESS);
  if (tessWorker) await tessWorker.terminate();
  tessWorker = await Tesseract.createWorker(langs.split("+"), 1, { logger: m => onLog && onLog(m) });
  tessLangs = langs; return tessWorker;
}
function ocrLines(data) {
  // lines in reading order, with their height; falls back to the plain text when the engine gives no layout
  const out = [];
  const walk = bl => { for (const b of bl || []) for (const p of b.paragraphs || []) { const ls = (p.lines || []).map(l => ({ s: (l.text || "").replace(/\s+$/, ""), h: l.bbox ? l.bbox.y1 - l.bbox.y0 : 0 })).filter(l => l.s.trim()); if (ls.length) out.push(ls); } };
  walk(data.blocks);
  if (!out.length) out.push((data.text || "").split("\n").filter(s => s.trim()).map(s => ({ s, h: 0 })));
  return out;
}
export function ocrToText(data) {
  const paras = ocrLines(data), all = paras.flat().map(l => l.h).filter(Boolean).sort((a, b) => a - b), med = all[Math.floor(all.length / 2)] || 0;
  const big = [], outp = [];
  for (const ls of paras) {
    const avg = ls.reduce((a, l) => a + l.s.length, 0) / ls.length;
    const verse = ls.length >= 2 && (avg < 48 || ls.some(l => /[॥।]\s*\d*\s*$/.test(l.s)));       // verses keep one line per line
    if (verse) outp.push(ls.map(l => l.s.trim()).join("\n"));
    else outp.push(ls.map(l => l.s.trim()).join(" ").replace(/(\S)- (\p{Ll})/gu, "$1$2"));
    if (med) for (const l of ls.slice(0, 2)) if (l.h >= med * 1.3 && l.s.trim().length <= 90) big.push(l.s.trim());
  }
  return { text: outp.join("\n"), big };
}
async function ocrPage(pdf, n, langs, onLog) {
  const page = await pdf.getPage(n), vp0 = page.getViewport({ scale: 1 });
  const scale = Math.max(1.5, Math.min(3, 1900 / vp0.width)), vp = page.getViewport({ scale });
  const cv = document.createElement("canvas"); cv.width = Math.floor(vp.width); cv.height = Math.floor(vp.height);
  try {
    await page.render({ canvasContext: cv.getContext("2d"), viewport: vp }).promise;
    const w = await ocrWorker(langs, onLog);
    const { data } = await w.recognize(cv);
    const { text, big } = ocrToText(data);
    const low = (data.words || []).length ? data.words.filter(x => x.confidence < 50).length / data.words.length : 0;
    return { text, big, conf: Math.round(data.confidence || 0), lowRatio: low };
  } finally {
    cv.width = cv.height = 0;                    // give the picture memory back at once (phones run out of it quickly)
    try { page.cleanup(); } catch {}
  }
}

// ---------------------------------------------------------------- whole-book pipeline
// returns { raw (page texts), big, conf, flags, outline, givenLabels, ocr:{done, failed:[{page, reason}]} }
export async function readBook(file, o, say) {
  const st = { raw: [], big: [], conf: [], flags: [], needs: [], ocr: { done: 0, failed: [] }, outline: [], givenLabels: null, n: 0 };
  if (/\.txt$/i.test(file.name)) {
    let cur = "";
    for (const p of (await file.text()).split(/\n\s*\n/)) { if (cur.length + p.length > 3500 && cur) { st.raw.push(cur); cur = ""; } cur += (cur ? "\n\n" : "") + p; }
    if (cur) st.raw.push(cur);
    st.n = st.raw.length; st.big = st.raw.map(() => []); st.conf = st.raw.map(() => null); return st;
  }
  const pdf = await openPdf(file); st.n = pdf.numPages; st.pdf = pdf;
  say(`Reading ${st.n} pages…`);
  for (let i = 1; i <= st.n; i++) {
    const pg = await pdf.getPage(i), t = await pageText(pg), q = textQuality(t.text);
    st.raw.push(t.text); st.big.push(t.big); st.conf.push(null); st.flags.push(0);
    st.needs.push(!(o.skip && o.skip.has(i)) && (q.broken || (q.short && await pageHasImages(pg))));
    try { pg.cleanup(); } catch {}
    if (i % 20 === 0) say(`Reading page ${i} of ${st.n}…`, i / st.n * 30);
  }
  st.outline = await outlineOf(pdf);
  try { const l = await pdf.getPageLabels(); if (l && l.some(Boolean)) st.givenLabels = l; } catch {}
  // OCR only where the PDF gives no usable text
  if (o.ocr !== "off") {
    const need = []; for (let i = 0; i < st.n; i++) if ((o.ocr === "all" && !(o.skip && o.skip.has(i + 1))) || st.needs[i]) need.push(i);
    st.ocr.needed = need.length;
    if (need.length) {
      say(`${need.length} page${need.length > 1 ? "s" : ""} have no usable text — running OCR (${o.langs.replace(/\+/g, ", ")}). This can take a few seconds per page.`, 30);
      let k = 0; const t0 = Date.now();
      for (const i of need) {
        if (o.cancel?.stop) throw new Error("Stopped");
        let r = null, err = "";
        for (let tries = 0; tries < 2 && !r; tries++) { try { r = await ocrPage(pdf, i + 1, o.langs); } catch (e) { err = e.message || String(e); tessWorker = null; } }
        k++;
        if (r && r.text.trim().length >= 5) { st.raw[i] = r.text; st.big[i] = r.big; st.conf[i] = r.conf; st.flags[i] = (r.conf < 70 || r.lowRatio > 0.25) ? 1 : 0; st.ocr.done++; }
        else { st.ocr.failed.push({ page: i + 1, reason: err || "nothing recognised" }); st.flags[i] = 1; st.conf[i] = 0; }
        const per = (Date.now() - t0) / k, left = Math.round(per * (need.length - k) / 1000);
        say(`OCR page ${i + 1} (${k}/${need.length}) · ${st.ocr.failed.length} failed · about ${left >= 90 ? Math.round(left / 60) + " min" : left + " s"} left`, 30 + 50 * k / need.length);
      }
      if (tessWorker) { await tessWorker.terminate(); tessWorker = null; }
    }
  }
  return st;
}
// text + contents + labels + tags, ready to store
export function buildRows(st, o) {
  let raw = st.raw;
  if (isBalaram(raw.slice(0, 50).join(" "))) raw = raw.map(debal);
  const r = indexBook(raw, { outline: st.outline, givenLabels: st.givenLabels, big: st.big, conf: st.conf, flags: st.flags });
  for (let i = 0; i < r.rows.length; i++) {
    const row = r.rows[i];
    row.text = reflow(row.text, st.conf[i] != null);
    if (st.ocr.failed.some(f => f.page === i + 1)) row.text = "[OCR could not read this page — administrator: please type or correct the text]";
  }
  return r;
}
function pairRows(rows) {
  const out = [];
  for (let i = 0; i < rows.length; i += 2) {
    const a = rows[i], b = rows[i + 1];
    out.push(b ? { ...a, pend: b.page, h: b.h || a.h, text: a.text + "\n" + b.text, ptag: a.ptag || b.ptag, flag: a.flag || b.flag, conf: a.conf == null ? b.conf : (b.conf == null ? a.conf : Math.min(a.conf, b.conf)) } : a);
  }
  return out;
}

// ---------------------------------------------------------------- sending a book in small pieces
// The server accepts a few passages per request (the free Cloudflare plan allows about 50 database queries per request), and every
// request is safe to repeat: a passage that is already stored is skipped, so a retry or a resumed upload never doubles pages.
const retry = async (fn, say) => {
  for (let tries = 0; ; tries++) {
    try { return await fn(); } catch (err) {
      if (tries >= 4 || /expired|not allowed/i.test(err.message)) throw err;
      say(`Network or server problem (${err.message}) — trying again (${tries + 1}/4)…`);
      await new Promise(r => setTimeout(r, 2500 * (tries + 1)));
    }
  }
};
async function sendRows(api, id, rows, say) {
  let sent = 0, batch = [], chars = 0;
  const flush = async () => {
    if (!batch.length) return;
    const b = batch; batch = []; chars = 0;
    await retry(() => api("/api/admin/book/pages", { book: id, pages: b }), say);
    sent += b.length; say(`Uploading… ${sent} of ${rows.length} passages`, 85 + 14 * sent / rows.length);
  };
  for (const r of rows) { batch.push(r); chars += r.text.length; if (batch.length >= 20 || chars > 350000) await flush(); }
  await flush();
}
async function sendToc(api, id, toc, offs, source, say) {
  if (!toc.length) return retry(() => api("/api/admin/book/toc", { book: id, toc: [], replace: true, final: true, offs, source }), say);
  for (let i = 0; i < toc.length; i += 40)
    await retry(() => api("/api/admin/book/toc", { book: id, toc: toc.slice(i, i + 40), start: i, replace: i === 0, final: i + 40 >= toc.length, offs, source }), say);
}
// keep the screen awake and warn before the tab is closed while a long upload is running
async function keepAwake() {
  let lock = null;
  try { lock = await navigator.wakeLock?.request("screen"); } catch {}
  const guard = e => { e.preventDefault(); e.returnValue = ""; };
  window.addEventListener("beforeunload", guard);
  return async () => { window.removeEventListener("beforeunload", guard); try { await lock?.release(); } catch {} };
}
// a book added earlier: contents and tags again from its stored text (done here in the browser, the server only stores the result)
export async function reindexFromStored(api, id, keepTags, say) {
  const texts = [], nums = []; let after = 0;
  for (;;) {
    const { pages } = await api(`/api/admin/book/pagetext?book=${id}&after=${after}`);
    if (!pages.length) break;
    for (const p of pages) { texts.push(p.text); nums.push(p.page); after = p.page; }
    say(`Reading the stored text… ${texts.length} passages`);
  }
  if (!texts.length) throw new Error("This book has no pages.");
  const r = indexBook(texts, {});
  const toc = r.toc.map(e => ({ ...e, pdfpage: nums[Math.min(nums.length, e.pdfpage) - 1] }));
  say("Saving the contents list…");
  await sendToc(api, id, toc, null, r.tocSource || "", say);                 // the server also gives every page its chapter title
  if (!keepTags) {
    await api("/api/admin/tags/edit", { book: id, from: 0, to: 1e9, tags: "" });
    for (const t of r.tags.slice(0, 400)) await api("/api/admin/tags/edit", { book: id, from: nums[t.from - 1], to: nums[t.to - 1], tags: t.tags });
  }
  return { toc: toc.length, tags: r.tags.length, source: r.tocSource };
}

// ---------------------------------------------------------------- the admin panel
export async function mountBooks(out, ctx) {
  const { $, esc, api, toast, adminView, resetBooks } = ctx;
  const { books } = await api("/api/admin/books");
  const cats = [...new Set(["Books", "Ācārya commentaries", ...books.map(b => b.grp)])];
  const cancel = { stop: false };
  out.innerHTML = `<form id="bf" class="review-form">
      <div class="lbl">Add a book — PDF (text, scanned, or mixed) or a .txt file. Searchable as soon as the upload finishes.</div>
      <div class="row3"><input id="bn" required maxlength="200" placeholder="Book name">
        <select id="bcat">${cats.map(c => `<option>${esc(c)}</option>`).join("")}<option value="__new">➕ New category…</option></select>
        <input id="bnewcat" maxlength="40" placeholder="New category, e.g. Research" hidden></div>
      <div class="row3"><input id="ba" maxlength="200" placeholder="Author / translator (optional)"><input id="bs" maxlength="500" placeholder="Source link (optional)"></div>
      <input id="bfile" type="file" accept=".pdf,.txt,application/pdf,text/plain" required>
      <div class="row3"><label class="when">OCR for scanned pages
          <select id="bocr"><option value="auto">Automatic — only pages without usable text</option><option value="off">Off</option><option value="all">Every page (re-read all text)</option></select></label>
        <label class="when">Languages <select id="blang"><option value="eng+hin+san">English + Hindi + Sanskrit</option><option value="eng">English only</option><option value="hin+san">Hindi + Sanskrit</option><option value="eng+hin">English + Hindi</option></select></label>
        <label class="when"><input type="checkbox" id="bpair" checked> join every 2 pages into one passage (halves the upload)</label></div>
      <button class="btn primary" type="submit">Upload book</button> <button class="btn" type="button" id="bstop" hidden>Stop</button>
      <progress id="bbar" max="100" value="0" hidden style="width:100%"></progress><div id="bprog" class="when"></div><div id="bfail" class="when"></div>
      ${books.some(b => b.status !== "ready") ? `<p class="when"><b>⚠ An earlier upload was interrupted:</b> ${books.filter(b => b.status !== "ready").map(b => esc(b.name) + " (" + b.npages + " pages stored)").join(", ")}. Use “Resume upload” in the list below with the same PDF (same page-joining setting), or delete it.</p>` : ""}
      <p class="when">Keep this tab open while a book uploads; the screen is kept awake and you are warned before leaving.</p>
      <p class="when">The contents list is taken from the PDF’s bookmarks, else its printed Contents page, else detected chapter headings; printed page numbers are told apart from PDF page numbers; repeated headers and footers are removed; keyword lines at the end of articles become tags. Uncertain pages, chapters and OCR text are flagged for review below. Free database: about 30,000 pages of uploads per day.</p>
    </form>
    <table class="tbl"><tr><th>Book</th><th>Category</th><th>Passages</th><th>Contents</th><th>Review</th><th></th></tr>${books.map(b =>
      `<tr><td><a href="#xbook=${b.id}">${esc(b.name)}</a><br><small>${esc(b.author || "")}${b.ocr ? " · OCR" : ""}${b.status !== "ready" ? " · " + esc(b.status) : ""}</small></td><td>${esc(b.grp)}</td><td>${b.npages}</td>
       <td>${b.ntoc ? `${b.ntoc} entries<br><small>${esc(b.toc_src || "")}</small>` : `<small>none yet</small>`}</td>
       <td><small>${b.nflag ? b.nflag + " pages<br>" : ""}${b.ntocflag ? b.ntocflag + " chapters<br>" : ""}${b.ntag ? b.ntag + " tagged" : ""}</small></td>
       <td>${b.status !== "ready" ? `<button class="btn small primary" data-resume="${b.id}">Resume upload</button> ` : ""}<button class="btn small" data-rev="${b.id}">Review / edit</button> <button class="btn small" data-delb="${b.id}">Delete</button></td></tr>`).join("") || `<tr><td colspan="6">No books added yet.</td></tr>`}</table><div id="brev"></div>`;
  $("#bcat").onchange = e => { $("#bnewcat").hidden = e.target.value !== "__new"; $("#bnewcat").required = e.target.value === "__new"; };
  out.querySelectorAll("[data-delb]").forEach(b => b.onclick = async () => {
    if (confirm("Delete this book and all its pages?")) { await api("/api/admin/book/delete", { book: +b.dataset.delb }); resetBooks(); adminView(); }
  });
  out.querySelectorAll("[data-rev]").forEach(b => b.onclick = () => reviewPanel(+b.dataset.rev, books.find(x => x.id === +b.dataset.rev)));
  $("#bstop").onclick = () => { cancel.stop = true; };

  // one upload: a new book, or the rest of a book whose upload was interrupted (id given: pages already stored are not sent again)
  async function runUpload({ file, id, name, grp, src, author, ocr, langs, pair }) {
    const prog = $("#bprog"), bar = $("#bbar"), btn = $("#bf button[type=submit]");
    const say = (t, pct) => { prog.textContent = t; if (pct != null) { bar.hidden = false; bar.value = pct; } };
    btn.disabled = true; cancel.stop = false; $("#bstop").hidden = false; $("#bfail").innerHTML = "";
    const release = await keepAwake();
    try {
      const stored = id ? new Set((await api(`/api/admin/book/progress?book=${id}`)).pages) : new Set();
      const o = { ocr, langs, cancel, skip: stored };
      const st = await readBook(file, o, say);
      say("Building the contents index…", 82);
      const r = buildRows(st, o);
      let rows = r.rows.filter(x => x.text.trim().length > 20 || x.flag);
      if (pair) rows = pairRows(rows);
      rows = rows.filter(x => !stored.has(x.page));
      if (!rows.length && !id) throw new Error("No text found. Turn OCR on (Automatic) for scanned PDFs.");
      const fl = st.ocr.failed;
      if (fl.length) $("#bfail").innerHTML = `⚠ OCR failed on ${fl.length} page${fl.length > 1 ? "s" : ""}: ${fl.slice(0, 60).map(f => `p. ${f.page}`).join(", ")}${fl.length > 60 ? "…" : ""}. They are stored as empty pages marked for review — correct them under “Review / edit”.`;
      if (!id) id = (await api("/api/admin/book", { name, grp, src, author, ocr: st.ocr.done + fl.length > 0 })).id;
      await sendRows(api, id, rows, say);
      say("Saving the contents list…", 99);
      await sendToc(api, id, r.toc, r.offset, r.tocSource, say);
      await retry(() => api("/api/admin/book/done", { book: id }), say);
      resetBooks();
      const flagged = r.toc.filter(t => t.flag).length + rows.filter(x => x.flag).length;
      prog.innerHTML = `✅ Done: ${rows.length} new passages${stored.size ? ` (${stored.size} were stored before)` : ""} in “${esc(grp || "the book's category")}”. Contents: ${r.toc.length} entries (${esc(r.tocSource || "none found")}) · ${r.tags.length} article${r.tags.length === 1 ? "" : "s"} with tags · ${st.ocr.done} page${st.ocr.done === 1 ? "" : "s"} OCR’d${flagged ? ` · <b>${flagged} item${flagged > 1 ? "s" : ""} flagged for review</b>` : ""}. <a href="#xbook=${id}">Open the book</a> — it is searchable now.`;
      bar.value = 100; setTimeout(adminView, 9000);
    } catch (err) {
      prog.innerHTML = `❌ ${esc(err.message)}${id ? ` <br><b>The pages sent so far are kept.</b> Use “Resume upload” in the list below with the same PDF to send the rest — nothing is stored twice.` : ""}`;
      if (id) setTimeout(() => adminView(), 12000);
    } finally { await release(); btn.disabled = false; $("#bstop").hidden = true; }
  }
  $("#bf").onsubmit = e => {
    e.preventDefault();
    const file = $("#bfile").files[0];
    if (!file) return;
    const grp = $("#bcat").value === "__new" ? $("#bnewcat").value.trim() : $("#bcat").value;
    runUpload({ file, name: $("#bn").value, grp, src: $("#bs").value, author: $("#ba").value, ocr: $("#bocr").value, langs: $("#blang").value, pair: $("#bpair").checked });
  };
  // an interrupted upload (the tab was closed or the phone went to sleep): send only what is missing
  out.querySelectorAll("[data-resume]").forEach(b => b.onclick = () => {
    const inp = document.createElement("input"); inp.type = "file"; inp.accept = ".pdf,.txt";
    inp.onchange = () => { const f = inp.files[0]; if (f) { $("#bf").scrollIntoView({ behavior: "smooth" }); runUpload({ file: f, id: +b.dataset.resume, ocr: $("#bocr").value, langs: $("#blang").value, pair: $("#bpair").checked }); } };
    inp.click();
  });

  // ------------------------------------------------------------ review / edit one book
  async function reviewPanel(id, b) {
    const box = $("#brev");
    box.innerHTML = `<p class="status"><span class="spin"></span> Loading…</p>`;
    box.scrollIntoView({ behavior: "smooth" });
    const r = await api("/api/admin/book/review?book=" + id);
    const lbl = p => (p.label ? `p. ${esc(p.label)}` : "") + (p.label && String(p.label) !== String(p.page) ? ` · PDF ${p.page}` : p.label ? "" : `PDF p. ${p.page}`);
    box.innerHTML = `<h3>${esc(b.name)} — review</h3>
      <p class="when">Contents source: <b>${esc(b.toc_src || "none")}</b>. Edits to text, chapters and tags update the search index at once.</p>
      <p><button class="btn" id="rx-text">↻ Reindex from stored text</button> <label class="btn">⤒ Re-read contents, page numbers and tags from the original PDF…<input type="file" id="rx-pdf" accept=".pdf" hidden></label> <span class="when" id="rx-msg"></span></p>
      <h4>Chapters / contents <span class="n">${r.toc.length}</span></h4>
      <table class="tbl" id="rx-toc"><tr><th>Level</th><th>Title</th><th>PDF page</th><th>Printed</th><th>From</th><th></th></tr>${r.toc.map(e => `<tr data-id="${e.id}" class="${e.flag ? "flag" : ""}">
        <td><input type="number" min="0" max="5" value="${e.lvl}" style="width:3.2em"></td><td><input value="${esc(e.title)}" style="width:100%"></td><td><input type="number" min="1" value="${e.pdfpage || ""}" style="width:5em"></td>
        <td>${esc(e.label || "")}</td><td><small>${esc(e.src || "")}${e.flag ? " ⚠ check" : ""}</small></td>
        <td><button class="btn small" data-ts="1">Save</button> <button class="btn small" data-td="1">✕</button></td></tr>`).join("")}</table>
      <p><button class="btn small" id="rx-addtoc">➕ Add chapter</button></p>
      <h4>Tags at the end of articles <span class="n">${r.tags.length}</span></h4>
      <table class="tbl" id="rx-tags"><tr><th>PDF pages</th><th>Tags (comma separated)</th><th></th></tr>${r.tags.map(t => `<tr data-f="${t.from}" data-t="${t.to}"><td>${t.from}–${t.to}</td><td><input value="${esc(t.tags)}" style="width:100%"></td><td><button class="btn small" data-gs="1">Save</button> <button class="btn small" data-gx="1">Clear</button></td></tr>`).join("") || `<tr><td colspan="3">No tag lines found. You can add tags for a page range below.</td></tr>`}</table>
      <p class="row3"><input id="rx-tf" type="number" min="1" placeholder="from PDF page"><input id="rx-tt" type="number" min="1" placeholder="to PDF page"><input id="rx-tg" placeholder="tag one, tag two"><button class="btn small" id="rx-addtag">Add tags</button></p>
      <h4>Pages to check <span class="n">${r.pages.length}</span></h4>
      ${r.pages.length ? `<ul class="results">${r.pages.map(p => `<li class="card" data-p="${p.id}"><div class="head"><h3>${lbl(p)}</h3><span class="when">${p.conf != null ? "OCR " + Math.round(p.conf) + "%" : ""}${p.flag ? " ⚠ flagged" : ""}</span></div><p>${esc(p.snip)}…</p><button class="btn small" data-pe="${p.id}">Edit text</button> <a class="btn small" href="#x=${p.id}">Open</a></li>`).join("")}</ul>` : `<p class="when">No uncertain pages.</p>`}`;
    const done = m => { $("#rx-msg").textContent = m; };
    $("#rx-text").onclick = async () => {
      done("Working…");
      try { const j = await reindexFromStored(api, id, r.tags.length > 0, done); done(`✓ ${j.toc} chapters (${j.source || "none"}), ${j.tags} tagged articles found.${r.tags.length ? " Your own tag edits were kept." : ""}`); resetBooks(); }
      catch (e) { done("❌ " + e.message); }
    };
    $("#rx-pdf").onchange = async ev => {
      const f = ev.target.files[0]; if (!f) return;
      try {
        const st = await readBook(f, { ocr: "off", langs: "eng" }, s => done(s));
        const rr = buildRows(st, { ocr: "off" });
        await sendToc(api, id, rr.toc, rr.offset, rr.tocSource, done);
        for (let i = 0; i < rr.rows.length; i += 40) await retry(() => api("/api/admin/book/apply", { book: id, rows: rr.rows.slice(i, i + 40).map(x => ({ page: x.page, label: x.label, h: x.h, ptag: x.ptag })) }), done);
        done(`✓ ${rr.toc.length} chapters (${rr.tocSource || "none"}), printed page numbers and ${rr.tags.length} tagged articles updated.`); resetBooks();
      } catch (e) { done("❌ " + e.message); }
    };
    box.querySelectorAll("[data-ts]").forEach(bt => bt.onclick = async () => {
      const tr = bt.closest("tr"), [lv, ti, pg] = tr.querySelectorAll("input");
      await api("/api/admin/toc/edit", { book: id, id: +tr.dataset.id, lvl: +lv.value, title: ti.value, pdfpage: +pg.value }); toast("Saved"); resetBooks();
    });
    box.querySelectorAll("[data-td]").forEach(bt => bt.onclick = async () => { await api("/api/admin/toc/edit", { book: id, id: +bt.closest("tr").dataset.id, action: "delete" }); resetBooks(); reviewPanel(id, b); });
    $("#rx-addtoc").onclick = async () => {
      const title = prompt("Chapter title:"); if (!title) return; const pdfpage = +prompt("PDF page where it starts:");
      if (pdfpage) { await api("/api/admin/toc/edit", { book: id, action: "add", title, pdfpage, lvl: 1 }); resetBooks(); reviewPanel(id, b); }
    };
    box.querySelectorAll("[data-gs]").forEach(bt => bt.onclick = async () => { const tr = bt.closest("tr"); await api("/api/admin/tags/edit", { book: id, from: +tr.dataset.f, to: +tr.dataset.t, tags: tr.querySelector("input").value }); toast("Tags saved"); });
    box.querySelectorAll("[data-gx]").forEach(bt => bt.onclick = async () => { const tr = bt.closest("tr"); await api("/api/admin/tags/edit", { book: id, from: +tr.dataset.f, to: +tr.dataset.t, tags: "" }); reviewPanel(id, b); });
    $("#rx-addtag").onclick = async () => { const f = +$("#rx-tf").value, t = +$("#rx-tt").value || f; if (!f || !$("#rx-tg").value.trim()) return; await api("/api/admin/tags/edit", { book: id, from: f, to: t, tags: $("#rx-tg").value }); toast("Tags saved"); reviewPanel(id, b); };
    box.querySelectorAll("[data-pe]").forEach(bt => bt.onclick = async () => {
      const { page } = await api("/api/admin/page?id=" + bt.dataset.pe);
      const m = document.createElement("div"); m.className = "modal";
      m.innerHTML = `<div class="modal-in" style="max-width:720px;width:95%"><h3>Edit page ${esc(page.label || page.page)}</h3><textarea rows="18" style="width:100%" maxlength="60000">${esc(page.text)}</textarea><p><button class="btn primary" data-s>Save</button> <button class="btn" data-c>Cancel</button></p></div>`;
      document.body.appendChild(m);
      m.querySelector("[data-c]").onclick = () => m.remove();
      m.querySelector("[data-s]").onclick = async () => { await api("/api/admin/page/edit", { id: page.id, text: m.querySelector("textarea").value }); m.remove(); toast("Saved and re-indexed"); reviewPanel(id, b); };
    });
  }
}
