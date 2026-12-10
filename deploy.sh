#!/bin/sh
# Publish site/ + worker to Cloudflare. Retries on network drops (already-uploaded files are skipped)
# and only says OK when Cloudflare confirms a new version.
cd "$(dirname "$0")"
PY=${PYTHON:-$(command -v python3.11 || command -v python3)}
"$PY" build/stamp.py || exit 1
LOG=$(mktemp)
for try in 1 2 3 4 5 6 7 8; do
  echo "--- deploy attempt $try"
  # a frozen upload (network drop) is killed after 40 min and retried
  perl -e 'alarm shift; exec @ARGV' 2400 npx wrangler deploy 2>&1 | tee "$LOG" | grep -E "Found|Uploaded [0-9]+ of|Success|Current Version|ERROR"
  if grep -q "Current Version ID" "$LOG" && ! grep -q "ERROR" "$LOG"; then echo "DEPLOY OK"; rm -f "$LOG"; exit 0; fi
  sleep $((try * 20))
done
echo "DEPLOY FAILED after 8 attempts"; rm -f "$LOG"; exit 1
