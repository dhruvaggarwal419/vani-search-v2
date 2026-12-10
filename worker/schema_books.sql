-- Books added by the admin from the website (no rebuild needed). Full-text search via FTS5.
-- Older databases are upgraded automatically by worker/books.js (ensureSchema).
CREATE TABLE IF NOT EXISTS books (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created TEXT NOT NULL DEFAULT (datetime('now')),
  name TEXT NOT NULL, grp TEXT NOT NULL, src TEXT, author TEXT,
  npages INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'uploading',      -- uploading | ready
  offs INTEGER, ocr INTEGER NOT NULL DEFAULT 0, toc_src TEXT
);
CREATE TABLE IF NOT EXISTS bpages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  book INTEGER NOT NULL, page INTEGER NOT NULL, h TEXT, text TEXT NOT NULL,   -- page = PDF page number
  ptag TEXT, label TEXT, pend INTEGER, conf REAL, flag INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS bpages_book ON bpages(book, page);
CREATE TABLE IF NOT EXISTS btoc (
  id INTEGER PRIMARY KEY AUTOINCREMENT, book INTEGER NOT NULL, ord INTEGER NOT NULL,
  lvl INTEGER NOT NULL DEFAULT 0, title TEXT NOT NULL, pdfpage INTEGER, label TEXT, src TEXT, conf REAL, flag INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS btoc_book ON btoc(book, ord);
CREATE VIRTUAL TABLE IF NOT EXISTS bpages_fts USING fts5(
  text, h, ptag, content='bpages', content_rowid='id', tokenize='unicode61 remove_diacritics 2');
CREATE TRIGGER IF NOT EXISTS bpages_ai AFTER INSERT ON bpages BEGIN
  INSERT INTO bpages_fts(rowid, text, h, ptag) VALUES (new.id, new.text, new.h, new.ptag);
END;
CREATE TRIGGER IF NOT EXISTS bpages_ad AFTER DELETE ON bpages BEGIN
  INSERT INTO bpages_fts(bpages_fts, rowid, text, h, ptag) VALUES ('delete', old.id, old.text, old.h, old.ptag);
END;
CREATE TRIGGER IF NOT EXISTS bpages_au AFTER UPDATE OF text, h, ptag ON bpages BEGIN
  INSERT INTO bpages_fts(bpages_fts, rowid, text, h, ptag) VALUES ('delete', old.id, old.text, old.h, old.ptag);
  INSERT INTO bpages_fts(rowid, text, h, ptag) VALUES (new.id, new.text, new.h, new.ptag);
END;
