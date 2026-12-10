"""Make one meaning-vector per document for Supabase pgvector.

Model: gte-small (384 dims). Supabase Edge Functions have the same model built in
(Supabase.ai.Session("gte-small")), so query vectors made there match these.

Text embedded: reference/title + translation + AI summary + tags. For lectures the
summary and tags describe the topic far better than the first 512 tokens of a transcript.

Output: out/embeddings.npy (float16, N x 384, L2-normalised; row = doc id)
"""
import json
import os
import time

import numpy as np
import torch
from sentence_transformers import SentenceTransformer

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "build", "out")


def text_of(d):
    parts = [d.get("r") or d.get("t", "")]
    if d.get("r") and d.get("t") != d.get("r"):
        parts.append(d["t"])
    for f in ("tl", "s"):
        if d.get(f):
            parts.append(d[f])
    if d.get("g"):
        parts.append("Topics: " + ", ".join(d["g"]))
    if len(parts) < 3 and d.get("b"):  # no summary: fall back to the start of the text
        parts.append(d["b"][:1500])
    return "\n".join(parts)


def main():
    docs = [json.loads(l) for l in open(f"{OUT}/docs.jsonl")]
    texts = [text_of(d) for d in docs]
    dev = "mps" if torch.backends.mps.is_available() else "cpu"
    model = SentenceTransformer("thenlper/gte-small", device=dev)
    model.max_seq_length = 512
    t0 = time.time()
    emb = model.encode(texts, batch_size=64, normalize_embeddings=True, show_progress_bar=False,
                       convert_to_numpy=True)
    np.save(f"{OUT}/embeddings.npy", emb.astype(np.float16))
    print(f"{len(texts)} vectors, dim {emb.shape[1]}, {time.time() - t0:.0f}s on {dev}")


if __name__ == "__main__":
    main()
