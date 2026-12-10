#!/bin/sh
# Rebuild everything: sheets -> docs -> search index in site/data/
set -e
PY=${PYTHON:-$(command -v python3.11 || command -v python3)}
cd "$(dirname "$0")"
"$PY" build/test_norm.py > /dev/null
[ -f build/out/pdf_docs.jsonl ] || "$PY" build/pdf_ingest.py   # slow (~2 min); delete the file to redo
"$PY" build/ingest.py
"$PY" build/index.py
"$PY" build/make_vocab.py    # prefix search (devot*)
"$PY" build/make_full.py     # complete passage lists of very common words (strict AND / NOT / phrase)
[ -f build/out/letter_topics.json ] && "$PY" build/letters_export.py   # Letters: Topic-wise
[ -f build/out/cm_structure.json ] && cp build/out/cm_structure.json site/data/cm-structure.json   # Caitanya-maṅgala: Khaṇḍa → chapter → subtopic
[ -f build/out/katha_structure.json ] && "$PY" build/articles_build.py   # Articles: issue / story indexes and title list
[ -f build/out/pastimes.json ] && "$PY" build/pastimes_resolve.py   # Read Related Pastimes
"$PY" build/stamp.py
