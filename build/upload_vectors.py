"""Upload out/embeddings.npy to the Supabase table public.passages.

The database connection string is read from the environment variable SUPABASE_DB_URL
or from a line SUPABASE_DB_URL=... in gita-search/.env (keep that file private; it is
in .gitignore). Find it in Supabase: Project -> Connect -> "Session pooler" URI.

Re-running replaces all rows, so run it again after every ./build.sh + embed.py.
"""
import json
import os
import sys

import numpy as np
import psycopg

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "build", "out")


def db_url():
    if os.environ.get("SUPABASE_DB_URL"):
        return os.environ["SUPABASE_DB_URL"]
    env = os.path.join(ROOT, ".env")
    if os.path.exists(env):
        for line in open(env):
            if line.startswith("SUPABASE_DB_URL="):
                return line.split("=", 1)[1].strip().strip('"')
    sys.exit("Set SUPABASE_DB_URL (see the top of this file).")


def main():
    emb = np.load(f"{OUT}/embeddings.npy").astype(np.float32)
    colls = [json.loads(l)["c"] for l in open(f"{OUT}/docs.jsonl")]
    assert len(colls) == len(emb), "embeddings are older than docs.jsonl: run build/embed.py again"
    with psycopg.connect(db_url()) as conn, conn.cursor() as cur:
        cur.execute("truncate public.passages")
        with cur.copy("copy public.passages (id, coll, embedding) from stdin") as cp:
            for i, (c, v) in enumerate(zip(colls, emb)):
                cp.write_row((i, c, "[" + ",".join(f"{x:.5f}" for x in v) + "]"))
        cur.execute("select count(*) from public.passages")
        print("rows in Supabase:", cur.fetchone()[0])


if __name__ == "__main__":
    main()
