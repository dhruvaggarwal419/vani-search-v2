-- Reviews and result feedback (Cloudflare D1)
CREATE TABLE IF NOT EXISTS reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created TEXT NOT NULL DEFAULT (datetime('now')),
  rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
  name TEXT, place TEXT, role TEXT,
  text TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',   -- pending | approved
  who TEXT                                  -- salted hash of IP+day, only for rate limiting
);
CREATE INDEX IF NOT EXISTS reviews_status ON reviews(status, id);
CREATE TABLE IF NOT EXISTS feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created TEXT NOT NULL DEFAULT (datetime('now')),
  q TEXT NOT NULL, doc INTEGER NOT NULL, vote INTEGER NOT NULL CHECK (vote IN (-1, 1)),
  note TEXT, who TEXT
);
CREATE INDEX IF NOT EXISTS feedback_q ON feedback(q);
