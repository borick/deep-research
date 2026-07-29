#!/usr/bin/env bash
# Start SearXNG and block until its JSON API actually answers.
#
# Why this exists: `searxng-wsl.sh status` reports FAILING for ~15s after start
# because SearXNG binds port 8888 before the Flask app is ready. And a bare
# `nohup ... &` from a `wsl -- ` one-shot gets killed when that wsl session
# exits, so the start and the wait must live in the same session.

set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
URL='http://127.0.0.1:8888/search?q=test&format=json'
TRIES=40

if curl -sf -o /dev/null "$URL"; then
  echo "READY (already running)"
  exit 0
fi

setsid nohup bash "$HERE/searxng-wsl.sh" start > /tmp/searxng.log 2>&1 < /dev/null &

for i in $(seq 1 $TRIES); do
  if curl -sf -o /dev/null "$URL"; then
    echo "READY"
    exit 0
  fi
  echo "  ...still booting ($i/$TRIES)"
  sleep 2
done

echo "TIMED OUT after ~$((TRIES * 2))s"
exit 1
