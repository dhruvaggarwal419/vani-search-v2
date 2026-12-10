// Meaning search: turn the query into a gte-small vector (built into Supabase Edge
// Functions, no outside AI service) and return the closest passage ids.
// POST { q: string, k?: number, colls?: string[] }  ->  { ids: number[], sims: number[] }
import { createClient } from "jsr:@supabase/supabase-js@2";

const session = new Supabase.ai.Session("gte-small");
const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  let body: { q?: string; k?: number; colls?: string[] };
  try { body = await req.json(); } catch { return json({ error: "bad json" }, 400); }
  const q = (body.q ?? "").trim().slice(0, 300);
  if (q.length < 2) return json({ ids: [], sims: [] });
  const k = Math.min(Math.max(body.k ?? 100, 1), 200);
  const colls = Array.isArray(body.colls) && body.colls.length ? body.colls.slice(0, 50).map(String) : null;

  const emb = await session.run(q, { mean_pool: true, normalize: true }) as number[];
  const { data, error } = await db.rpc("match_passages", { query_embedding: emb, match_count: k, colls });
  if (error) return json({ error: error.message }, 500);
  return json({ ids: data.map((r: { id: number }) => r.id), sims: data.map((r: { similarity: number }) => r.similarity) });
});
