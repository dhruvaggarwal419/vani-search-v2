// Vāṇī Search worker: serves the static site (site/) and a small API for reviews and
// result feedback, stored in Cloudflare D1. Only /api/* reaches this code.
//
//   GET  /api/reviews                 approved reviews + average rating
//   POST /api/review   {rating, name, place, role, text}      -> saved as "pending"
//   POST /api/feedback {q, doc, vote: 1|-1, note}
//   GET  /api/admin/reviews?status=pending       (Authorization: Bearer ADMIN_TOKEN)
//   POST /api/admin/review {id, action: "approve"|"delete"}  (same header)
//   GET  /api/admin/feedback                     (same header) worst-rated searches

import { publicRoutes, adminRoutes, ensureSchema } from "./books.js";
import { letterRoutes } from "./letters.js";
const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
const clip = (s, n) => (typeof s === "string" ? s.trim().slice(0, n) : "");

async function who(req, env) {
  // salted per-day hash: lets us limit spam without storing anyone's IP
  const ip = req.headers.get("CF-Connecting-IP") || "?";
  const day = new Date().toISOString().slice(0, 10);
  const data = new TextEncoder().encode(`${env.SALT || "vani"}|${ip}|${day}`);
  const h = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(h)].slice(0, 12).map(b => b.toString(16).padStart(2, "0")).join("");
}

// ---- administrators: the ADMIN_TOKEN secret is the master password; more admins live in D1
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
async function pwHash(password, saltHex) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const salt = new Uint8Array(saltHex.match(/../g).map(h => parseInt(h, 16)));
  return hex(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: 20000 }, key, 256));
}
function same(a, b) {            // constant-time string compare
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
// returns {name, root} for a logged-in admin, else null
async function adminOf(req, env) {
  const t = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!t) return null;
  if (env.ADMIN_TOKEN && t.length >= 12 && same(t, env.ADMIN_TOKEN)) return { name: "admin", root: 1 };
  if (!/^[0-9a-f]{64}$/.test(t)) return null;
  return await env.DB.prepare("SELECT name, root FROM sessions WHERE token=? AND expires > datetime('now')").bind(t).first();
}

async function api(req, env, url) {
  const db = env.DB;
  const p = url.pathname;

  if (p === "/api/reviews" && req.method === "GET") {
    const { results } = await db.prepare(
      "SELECT id, created, rating, name, place, role, text FROM reviews WHERE status='approved' ORDER BY id DESC LIMIT 100").all();
    const s = await db.prepare("SELECT COUNT(*) n, AVG(rating) avg FROM reviews WHERE status='approved'").first();
    return json({ reviews: results, count: s.n, avg: s.avg ? Math.round(s.avg * 10) / 10 : null });
  }

  if (p === "/api/review" && req.method === "POST") {
    const b = await req.json().catch(() => null);
    if (!b) return json({ error: "bad request" }, 400);
    const rating = Math.round(Number(b.rating));
    const text = clip(b.text, 1500);
    if (!(rating >= 1 && rating <= 5) || text.length < 3) return json({ error: "Please give a rating and a few words." }, 400);
    if (b.website) return json({ ok: true }); // honeypot field filled by bots
    const w = await who(req, env);
    const c = await db.prepare("SELECT COUNT(*) n FROM reviews WHERE who=?").bind(w).first();
    if (c.n >= 3) return json({ error: "Thank you! You have already sent reviews today." }, 429);
    // reviews appear at once (no approval step); admins can delete unwanted ones
    await db.prepare("INSERT INTO reviews (rating, name, place, role, text, who, status) VALUES (?,?,?,?,?,?,'approved')")
      .bind(rating, clip(b.name, 60), clip(b.place, 60), clip(b.role, 60), text, w).run();
    return json({ ok: true });
  }

  if (p === "/api/feedback" && req.method === "POST") {
    const b = await req.json().catch(() => null);
    const vote = Number(b?.vote), doc = Number(b?.doc);
    if (!b || ![1, -1].includes(vote) || !Number.isInteger(doc) || !clip(b.q, 200)) return json({ error: "bad request" }, 400);
    const w = await who(req, env);
    const c = await db.prepare("SELECT COUNT(*) n FROM feedback WHERE who=?").bind(w).first();
    if (c.n >= 300) return json({ ok: true });
    await db.prepare("INSERT INTO feedback (q, doc, vote, note, who) VALUES (?,?,?,?,?)")
      .bind(clip(b.q, 200).toLowerCase(), doc, vote, clip(b.note, 500), w).run();
    return json({ ok: true });
  }

  { const r = await letterRoutes({ p, req, db, json, clip, admin: null }); if (r && p === "/api/letter-topics") return r; }
  // ---- books added by the admin (searchable at once, stored in D1 with FTS5): see books.js
  { const r = await publicRoutes({ p, req, url, db, json, clip }); if (r) return r; }
  let m;
  // ---- login / logout
  if (p === "/api/login" && req.method === "POST") {
    const b = await req.json().catch(() => ({}));
    const name = clip(b.name, 60), password = typeof b.password === "string" ? b.password.slice(0, 200) : "";
    const w = await who(req, env);
    const f = await db.prepare("SELECT COUNT(*) n FROM login_fails WHERE who=? AND at > datetime('now','-1 hour')").bind(w).first();
    if (f.n >= 10) return json({ error: "Too many wrong attempts. Please try again after an hour." }, 429);
    let root = 0, ok = false, display = name;
    if (env.ADMIN_TOKEN && password.length >= 12 && same(password, env.ADMIN_TOKEN)) { ok = true; root = 1; display = name || "admin"; }
    else {
      // name is optional: with a name, check that administrator; without one, check every administrator's password
      const { results } = name
        ? await db.prepare("SELECT name, salt, hash FROM admins WHERE name=?").bind(name).all()
        : await db.prepare("SELECT name, salt, hash FROM admins ORDER BY id LIMIT 25").all();
      for (const a of results) {
        if (same(await pwHash(password, a.salt), a.hash)) { ok = true; display = a.name; break; }
      }
    }
    if (!ok) {
      await db.prepare("INSERT INTO login_fails (who) VALUES (?)").bind(w).run();
      return json({ error: "Wrong name or password." }, 401);
    }
    const token = hex(crypto.getRandomValues(new Uint8Array(32)));
    await db.batch([
      db.prepare("DELETE FROM sessions WHERE expires < datetime('now')"),
      db.prepare("DELETE FROM login_fails WHERE at < datetime('now','-1 day')"),
      db.prepare("INSERT INTO sessions (token, name, root, expires) VALUES (?,?,?,datetime('now','+30 days'))").bind(token, display, root),
    ]);
    return json({ token, name: display, root });
  }
  if (p === "/api/logout" && req.method === "POST") {
    const t = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
    if (/^[0-9a-f]{64}$/.test(t)) await db.prepare("DELETE FROM sessions WHERE token=?").bind(t).run();
    return json({ ok: true });
  }

  if (p.startsWith("/api/admin/")) {
    const me = await adminOf(req, env);
    if (!me) return json({ error: "not allowed" }, 401);
    if (p === "/api/admin/me") return json(me);
    if (p === "/api/admin/admins" && req.method === "GET") {
      const { results } = await db.prepare("SELECT id, name, created, created_by FROM admins ORDER BY id").all();
      return json({ admins: results });
    }
    if (p === "/api/admin/admins" && req.method === "POST") {      // add another administrator
      const b = await req.json().catch(() => ({}));
      const name = clip(b.name, 60), password = typeof b.password === "string" ? b.password : "";
      if (!/^[\p{L}\p{N} ._-]{2,60}$/u.test(name)) return json({ error: "Name: 2–60 letters or numbers." }, 400);
      if (password.length < 8) return json({ error: "Password must have at least 8 characters." }, 400);
      if (name.toLowerCase() === "admin") return json({ error: "That name is reserved." }, 400);
      const salt = hex(crypto.getRandomValues(new Uint8Array(16)));
      try {
        await db.prepare("INSERT INTO admins (name, salt, hash, created_by) VALUES (?,?,?,?)").bind(name, salt, await pwHash(password, salt), me.name).run();
      } catch { return json({ error: "An administrator with this name already exists." }, 400); }
      return json({ ok: true });
    }
    if (p === "/api/admin/admins/delete" && req.method === "POST") {
      const b = await req.json().catch(() => ({}));
      const a = await db.prepare("SELECT name FROM admins WHERE id=?").bind(+b.id).first();
      if (!a) return json({ error: "not found" }, 404);
      if (a.name.toLowerCase() === String(me.name).toLowerCase()) return json({ error: "You cannot remove yourself." }, 400);
      await db.batch([db.prepare("DELETE FROM admins WHERE id=?").bind(+b.id), db.prepare("DELETE FROM sessions WHERE name=? AND root=0").bind(a.name)]);
      return json({ ok: true });
    }
    { const r = await adminRoutes({ p, req, url, db, json, clip }); if (r) return r; }
    { const r = await letterRoutes({ p, req, db, json, clip, admin: me }); if (r) return r; }
    if (p === "/api/admin/reviews") {
      const st = url.searchParams.get("status") === "approved" ? "approved" : "pending";
      const { results } = await db.prepare("SELECT id, created, rating, name, place, role, text, status FROM reviews WHERE status=? ORDER BY id DESC LIMIT 200").bind(st).all();
      return json({ reviews: results });
    }
    if (p === "/api/admin/review" && req.method === "POST") {
      const b = await req.json().catch(() => ({}));
      const id = Number(b.id);
      if (b.action === "approve") await db.prepare("UPDATE reviews SET status='approved' WHERE id=?").bind(id).run();
      else if (b.action === "delete") await db.prepare("DELETE FROM reviews WHERE id=?").bind(id).run();
      else return json({ error: "bad action" }, 400);
      return json({ ok: true });
    }
    if (p === "/api/admin/feedback") {
      const { results } = await db.prepare(
        `SELECT q, doc, SUM(vote) score, COUNT(*) n, GROUP_CONCAT(note, ' | ') notes
         FROM feedback GROUP BY q, doc ORDER BY score ASC, n DESC LIMIT 200`).all();
      return json({ feedback: results });
    }
  }
  return json({ error: "not found" }, 404);
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname.startsWith("/api/")) {
      try { return await api(req, env, url); } catch (e) { return json({ error: "server error" }, 500); }
    }
    return env.ASSETS.fetch(req);
  },
};
