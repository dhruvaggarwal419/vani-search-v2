// Letters by topic: the topic assignments themselves are static (site/data/letter-topics.json, made at build time);
// what administrators change on the website is stored here and laid over them in the browser:
//   letter_topic_edits   one row per letter the admin edited: its complete list of topics (replaces the built-in list)
//   letter_topics_custom topics the admin added
// Shared by both sites (copy kept identical in vani-search-v2/worker/letters.js).
let ready = null;
function ensure(db) {
  if (!ready) ready = db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS letter_topic_edits (doc INTEGER PRIMARY KEY, topics TEXT NOT NULL, by TEXT, updated TEXT NOT NULL DEFAULT (datetime('now')))`),
    db.prepare(`CREATE TABLE IF NOT EXISTS letter_topics_custom (key TEXT PRIMARY KEY, title TEXT NOT NULL, by TEXT, created TEXT NOT NULL DEFAULT (datetime('now')))`),
  ]).catch(e => { ready = null; throw e; });
  return ready;
}
const KEY = /^[a-z0-9][a-z0-9-]{1,60}$/;

export async function letterRoutes({ p, req, db, json, clip, admin }) {
  if (p !== "/api/letter-topics" && !p.startsWith("/api/admin/letter-topics")) return null;
  await ensure(db);
  if (p === "/api/letter-topics" && req.method === "GET") {
    const [e, c] = await Promise.all([db.prepare("SELECT doc, topics FROM letter_topic_edits").all(), db.prepare("SELECT key, title FROM letter_topics_custom ORDER BY created").all()]);
    const edits = {}; for (const r of e.results) { try { edits[r.doc] = JSON.parse(r.topics); } catch {} }
    return json({ edits, custom: c.results });
  }
  if (!admin) return json({ error: "not allowed" }, 401);
  const b = req.method === "POST" ? await req.json().catch(() => ({})) : {};
  if (p === "/api/admin/letter-topics/set" && req.method === "POST") {         // {doc, topics:[keys]} — the letter's full list
    const doc = Number(b.doc);
    if (!Number.isInteger(doc) || doc < 0) return json({ error: "bad letter" }, 400);
    const keys = [...new Set((Array.isArray(b.topics) ? b.topics : []).map(String))].filter(k => KEY.test(k)).slice(0, 20);
    await db.prepare("INSERT INTO letter_topic_edits (doc, topics, by) VALUES (?,?,?) ON CONFLICT(doc) DO UPDATE SET topics=excluded.topics, by=excluded.by, updated=datetime('now')").bind(doc, JSON.stringify(keys), clip(admin.name, 60)).run();
    return json({ ok: true, topics: keys });
  }
  if (p === "/api/admin/letter-topics/reset" && req.method === "POST") {       // back to the built-in topics
    await db.prepare("DELETE FROM letter_topic_edits WHERE doc=?").bind(Number(b.doc)).run();
    return json({ ok: true });
  }
  if (p === "/api/admin/letter-topics/topic" && req.method === "POST") {       // new topic
    const title = clip(b.title, 60);
    if (title.length < 2) return json({ error: "Topic name needed (2+ letters)." }, 400);
    const key = "c-" + title.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 50);
    if (!KEY.test(key)) return json({ error: "Please use letters or numbers in the name." }, 400);
    await db.prepare("INSERT OR IGNORE INTO letter_topics_custom (key, title, by) VALUES (?,?,?)").bind(key, title, clip(admin.name, 60)).run();
    return json({ ok: true, key, title });
  }
  return json({ error: "not found" }, 404);
}
