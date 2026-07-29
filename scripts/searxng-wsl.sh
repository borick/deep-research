#!/usr/bin/env bash
# Set up and run SearXNG inside WSL, with no Docker and no root.
#
# Ubuntu 24.04 ships python3 without ensurepip, and installing python3.12-venv
# needs sudo — so this builds the venv with --without-pip and bootstraps pip
# into it instead. Nothing outside ~/searxng is touched.
#
#   setup:  bash searxng-wsl.sh install
#   run:    bash searxng-wsl.sh start
#   check:  bash searxng-wsl.sh status
set -euo pipefail

ROOT="$HOME/searxng"
SRC="$ROOT/searxng"
VENV="$SRC/.venv"
SETTINGS="$ROOT/settings.yml"
PORT=8888

install_searxng() {
  mkdir -p "$ROOT"
  if [ ! -d "$SRC/.git" ]; then
    git clone --depth 1 https://github.com/searxng/searxng.git "$SRC"
  fi

  if [ ! -x "$VENV/bin/pip" ]; then
    rm -rf "$VENV"
    python3 -m venv --without-pip "$VENV"
    curl -fsSL https://bootstrap.pypa.io/get-pip.py -o /tmp/get-pip.py
    "$VENV/bin/python3" /tmp/get-pip.py -q
  fi

  "$VENV/bin/pip" install -q --upgrade pip setuptools wheel
  # Install requirements only, and run from the source tree.
  # `pip install -e .` cannot work here: SearXNG's setup.py imports searx,
  # which imports msgspec, before the dependencies exist.
  "$VENV/bin/pip" install -q -r "$SRC/requirements.txt"

  [ -f "$SETTINGS" ] || write_settings
  ensure_secret_key
  echo "installed. run: bash $0 start"
}

write_settings() {
  cat > "$SETTINGS" <<'YAML'
# Minimal SearXNG config for deep-research.
use_default_settings: true

general:
  debug: false
  instance_name: "deep-research local"

server:
  bind_address: "0.0.0.0"   # so Windows can reach it through WSL
  port: 8888
  secret_key: "SET_BY_SCRIPT"
  limiter: false            # single local user; the bot limiter blocks our own queries
  public_instance: false
  image_proxy: false

search:
  safe_search: 0
  formats:
    - html
    - json                  # REQUIRED: without this the client gets HTTP 403
YAML
}

ensure_secret_key() {
  local current
  current=$(grep -E '^\s*secret_key:' "$SETTINGS" | sed -E 's/.*secret_key:\s*"?([^"]*)"?.*/\1/')
  if [ -z "$current" ] || [ "$current" = "SET_BY_SCRIPT" ]; then
    local key
    key=$("$VENV/bin/python3" -c 'import secrets; print(secrets.token_hex(32))')
    "$VENV/bin/python3" - "$SETTINGS" "$key" <<'PY'
import re, sys
path, key = sys.argv[1], sys.argv[2]
text = open(path, encoding='utf-8').read()
text = re.sub(r'^(\s*secret_key:).*$', r'\1 "%s"' % key, text, count=1, flags=re.M)
open(path, 'w', encoding='utf-8').write(text)
PY
    echo "generated a new secret_key"
  fi
}

start_searxng() {
  ensure_secret_key
  cd "$SRC"
  echo "starting SearXNG on http://127.0.0.1:$PORT (ctrl-c to stop)"
  # PYTHONPATH, not an installed package — see the install note above.
  SEARXNG_SETTINGS_PATH="$SETTINGS" PYTHONPATH="$SRC" \
    "$VENV/bin/python3" -m searx.webapp
}

status_searxng() {
  if curl -fsS "http://127.0.0.1:$PORT/healthz" >/dev/null 2>&1; then
    echo "up on $PORT"
    curl -fsS "http://127.0.0.1:$PORT/search?q=test&format=json" \
      | head -c 120 | grep -q '{' && echo "json api: ok" || echo "json api: FAILING (check search.formats)"
  else
    echo "down"
  fi
}

case "${1:-}" in
  install) install_searxng ;;
  start)   start_searxng ;;
  status)  status_searxng ;;
  *) echo "usage: bash $0 {install|start|status}"; exit 2 ;;
esac
