"""Local stand-in for the Supabase 'search' Edge Function (same model, same JSON), for testing.
Run:  python3 build/mock_semantic.py   then set SEMANTIC.url = "http://localhost:8766" in site/config.js
"""
import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import numpy as np
from sentence_transformers import SentenceTransformer

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "out")
E = np.load(f"{OUT}/embeddings.npy").astype(np.float32)
model = SentenceTransformer("thenlper/gte-small", device="cpu")


class H(BaseHTTPRequestHandler):
    def _cors(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "authorization, apikey, content-type")

    def do_OPTIONS(self):
        self.send_response(200); self._cors(); self.end_headers()

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        v = model.encode([body["q"]], normalize_embeddings=True)[0]
        sims = E @ v
        top = np.argsort(-sims)[: int(body.get("k", 100))]
        out = json.dumps({"ids": top.tolist(), "sims": [float(sims[i]) for i in top]}).encode()
        self.send_response(200); self._cors(); self.send_header("Content-Type", "application/json"); self.end_headers()
        self.wfile.write(out)

    def log_message(self, *a):
        pass


ThreadingHTTPServer(("localhost", 8766), H).serve_forever()
