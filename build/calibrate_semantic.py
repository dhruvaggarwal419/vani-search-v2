"""Pick the similarity cutoff of the optional meaning search (SEMANTIC.minSim in site/config.js; 0.8 by default) from data.

  python build/calibrate_semantic.py --docs build/out/docs.jsonl            # embeds every passage (gte-small, same text as embed.py)
  python build/calibrate_semantic.py ... --labels my_labels.csv             # after you label the CSV it wrote (relevant = 1 / 0)

Without labels it measures (1) how many passages each cutoff lets through per question and (2) the NOISE FLOOR: the highest
similarity that unrelated control questions (lines starting with ~ in calibration_queries.txt) reach. A cutoff below that floor
admits unrelated passages. It writes calibration_top.csv (top 15 passages per question) so a person can mark which are really
relevant; with those labels it reports precision / recall per cutoff and the cutoff with the best F0.5 (precision counts more).
Nothing here needs Supabase. Run on a GPU machine: ~66,000 passages."""
import argparse, csv, json, os, sys
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))


def text_of(d):                      # identical to embed.py
    parts = [d.get("r") or d.get("t", "")]
    if d.get("r") and d.get("t") != d.get("r"):
        parts.append(d["t"])
    for f in ("tl", "s"):
        if d.get(f):
            parts.append(d[f])
    if d.get("g"):
        parts.append("Topics: " + ", ".join(d["g"]))
    if len(parts) < 3 and d.get("b"):
        parts.append(d["b"][:1500])
    return "\n".join(parts)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--docs", default=os.path.join(HERE, "out", "docs.jsonl"))
    ap.add_argument("--queries", default=os.path.join(HERE, "calibration_queries.txt"))
    ap.add_argument("--out", default=os.path.join(HERE, "out"))
    ap.add_argument("--labels")
    ap.add_argument("--device", default="auto", help="auto | cpu | cuda (use cpu on a GPU that other people are using)")
    ap.add_argument("--batch", type=int, default=64)
    a = ap.parse_args()
    qs = [l.strip() for l in open(a.queries, encoding="utf-8") if l.strip() and not l.startswith("#")]
    control = [q.startswith("~") for q in qs]
    qs = [q.lstrip("~ ").strip() for q in qs]
    docs = [json.loads(l) for l in open(a.docs, encoding="utf-8")]
    emb_path = os.path.join(a.out, "calib_embeddings.npy")
    from sentence_transformers import SentenceTransformer
    import torch
    dev = a.device if a.device != "auto" else ("cuda" if torch.cuda.is_available() else ("mps" if torch.backends.mps.is_available() else "cpu"))
    model = SentenceTransformer("thenlper/gte-small", device=dev)
    model.max_seq_length = 512
    if os.path.exists(emb_path) and np.load(emb_path, mmap_mode="r").shape[0] == len(docs):
        E = np.load(emb_path).astype(np.float32)
    else:
        E = model.encode([text_of(d) for d in docs], batch_size=a.batch, normalize_embeddings=True, convert_to_numpy=True, show_progress_bar=False).astype(np.float32)
        np.save(emb_path, E.astype(np.float16))
    Q = model.encode(qs, normalize_embeddings=True, convert_to_numpy=True).astype(np.float32)
    S = Q @ E.T                                            # cosine similarities
    cuts = [0.70, 0.75, 0.78, 0.80, 0.82, 0.85, 0.88, 0.90]
    print(f"{len(docs)} passages, {len(qs)} questions ({sum(control)} unrelated controls), device {dev}\n")
    print("question".ljust(62), "top1  " + " ".join(f">={c:.2f}".rjust(7) for c in cuts))
    for i, q in enumerate(qs):
        s = S[i]
        print(("~ " if control[i] else "  ") + q[:60].ljust(60), f"{s.max():.3f} " + " ".join(str(int((s >= c).sum())).rjust(7) for c in cuts))
    floor = np.array([S[i].max() for i in range(len(qs)) if control[i]])
    top1 = np.array([S[i].max() for i in range(len(qs)) if not control[i]])
    print(f"\nNOISE FLOOR (best similarity reached by unrelated questions): max {floor.max():.3f}, mean {floor.mean():.3f}")
    print(f"on-topic questions: top-1 similarity min {top1.min():.3f}, median {np.median(top1):.3f}")
    print("a cutoff at or below the floor lets unrelated passages in; suggested minimum cutoff = floor + 0.01 =", round(float(floor.max()) + 0.01, 3))
    rows = []
    for i, q in enumerate(qs):
        if control[i]:
            continue
        for r, j in enumerate(np.argsort(-S[i])[:15]):
            d = docs[j]
            rows.append([i, q, r + 1, int(j), round(float(S[i][j]), 4), d.get("r") or d.get("t"), (d.get("tl") or d.get("s") or d.get("b") or "")[:200].replace("\n", " "), ""])
    with open(os.path.join(a.out, "calibration_top.csv"), "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f); w.writerow(["qid", "question", "rank", "doc", "similarity", "passage", "text", "relevant(1/0)"]); w.writerows(rows)
    print("wrote", os.path.join(a.out, "calibration_top.csv"), "- mark the last column 1/0, then run again with --labels")
    if a.labels:
        L = [r for r in csv.DictReader(open(a.labels, encoding="utf-8")) if r["relevant(1/0)"] in ("0", "1")]
        print(f"\nlabelled {len(L)} passages")
        tot_rel = sum(int(r["relevant(1/0)"]) for r in L)
        best = None
        for c in [x / 100 for x in range(60, 96)]:
            tp = sum(1 for r in L if float(r["similarity"]) >= c and r["relevant(1/0)"] == "1"); n = sum(1 for r in L if float(r["similarity"]) >= c)
            P = tp / n if n else 0; R = tp / tot_rel if tot_rel else 0; F = (1.25 * P * R / (0.25 * P + R)) if P + R else 0
            if c in cuts or best is None or F > best[1]:
                print(f"cutoff {c:.2f}: precision {P:.2f} recall {R:.2f} F0.5 {F:.2f} ({n} passages)")
            if best is None or F > best[1]:
                best = (c, F)
        print("\nbest cutoff by F0.5:", best[0])


if __name__ == "__main__":
    main()
