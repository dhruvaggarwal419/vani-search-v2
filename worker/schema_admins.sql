-- Administrators added from the site (the ADMIN_TOKEN secret is the master login) and login sessions
CREATE TABLE IF NOT EXISTS admins (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  salt TEXT NOT NULL, hash TEXT NOT NULL,
  created TEXT NOT NULL DEFAULT (datetime('now')), created_by TEXT
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY, name TEXT NOT NULL, root INTEGER NOT NULL DEFAULT 0,
  created TEXT NOT NULL DEFAULT (datetime('now')), expires TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS login_fails (who TEXT NOT NULL, at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE INDEX IF NOT EXISTS login_fails_who ON login_fails(who, at);
