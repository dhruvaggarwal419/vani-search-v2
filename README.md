# Vāṇī Search

Search website over Śrīla Prabhupāda's books (BG, SB, CC, NOI, NOD, KB, Līlāmṛta),
lectures, conversations, morning walks, interviews, letters, and ācārya commentaries from the
Acharyas Folio PDF (BG with VCT & BV, SB cantos 1–12, Gopāla-campū, Garga-saṁhitā, Harivaṁśa) —
47,572 passages. Made by devotees, for devotees; not an official ISKCON/BBT site.

- Keyword search with any spelling: Krishna = Kṛṣṇa = krsna; Hindi script works (क्रोध → krodha).
- Related words (switchable): lust → kāma, anger → krodha, soul → ātmā, surrender → prapanna.
  Built from the books' own word-for-word meanings, so nothing is AI-invented.
- AI topic tags: shown with results; tap a tag to list every passage carrying it.
- Śloka search: part of a verse in IAST, plain ASCII or Devanagari (`karmany evadhikaras te`, `यदा यदा हि धर्मस्य`).
- Reviews (approved before showing) and 👍/👎 on results, stored in Cloudflare D1 (`worker/`).
- Installable app (PWA) with offline cache; share to WhatsApp; saved passages; verse of the day; font size.
- Verse jump: `BG 3.37`, `SB 1.2.6`, `CC Madhya 20.108`, also shows lectures given on that verse.
- Reader page: verse, word-for-word, translation, summary, purport/transcript, audio,
  highlighted matches with "next match", and a button to the original source page.
- Ranking boost: Gītā > Bhāgavatam > Caitanya-caritāmṛta > other books > lectures/talks > letters
  (`PRIOR` in `build/index.py`).

No server, no database: the browser downloads only the small index pieces it needs.

## Rebuild after changing data

```sh
./build.sh          # sheets in raw/ -> build/out/docs.jsonl -> site/data/
python3 -m http.server 8765 -d site   # then open http://localhost:8765
```

Needs Python 3 with `openpyxl`, and Node (only for the normaliser test).
`build/norm.py` and `site/norm.js` must stay identical in behaviour; `build/test_norm.py` checks this.

To add a new sheet: add a loader in `build/ingest.py` and a line in `COLLECTIONS`.

## Put it online (free)

The `site/` folder is the whole website (about 175 MB, 4,400 files).

**Live at https://vani-search.gita-search.workers.dev** (Cloudflare; free, unlimited traffic).
To publish changes after a rebuild (config is in `wrangler.jsonc`, it uploads only `site/`):
```sh
npx wrangler deploy
```
Netlify or GitHub Pages also work.

## Reviews admin

Set an admin password once (type it yourself, keep it private):
```sh
npx wrangler secret put ADMIN_TOKEN
```
Then open `/admin.html` on the site to approve/delete reviews and see 👎 feedback.

## Layout

```
raw/            downloaded Google-Drive data (sheets + Acharyas Folio PDF)
build/ingest.py sheets -> one clean document per line
build/index.py  documents -> search index (BM25 with field weights, tags, variants, glossary)
build/norm.py   text normalisation (mirrors site/norm.js)
build/pdf_ingest.py  Acharyas Folio PDF -> commentary documents (Balaram font -> Unicode)
build/embed.py  meaning vectors (gte-small) for optional Supabase search (supabase/)
worker/         Cloudflare Worker: /api/* for reviews + feedback (D1 database vani-reviews)
site/           the website (index.html, app.js, norm.js, style.css, sw.js, admin.html, data/)
```

## Still to do

- Meaning search: create Supabase project, apply supabase/migrations, run build/upload_vectors.py,
  deploy supabase/functions/search, fill site/config.js. (Re-run build/embed.py first: docs changed.)


## What is in this repository
Code only. The generated search data (`site/data`), the PDF files (`site/pdf`), the source texts (`raw`, `build/out`) and all secrets are NOT included. Rebuild the data with `build.sh` from your own source files.
