#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

FORCE_REINSTALL=0
FORCE_REBUILD=0
for arg in "$@"; do
  case "$arg" in
    --reinstall) FORCE_REINSTALL=1 ;;
    --rebuild) FORCE_REBUILD=1 ;;
  esac
done

# Finder/non-login shells on macOS may omit Homebrew or nvm from PATH.
if ! command -v node >/dev/null 2>&1; then
  for dir in /opt/homebrew/bin /usr/local/bin; do
    if [ -x "$dir/node" ]; then
      export PATH="$dir:$PATH"
      break
    fi
  done
fi
if ! command -v node >/dev/null 2>&1; then
  NVM_HOME="${NVM_DIR:-$HOME/.nvm}"
  if [ -s "$NVM_HOME/nvm.sh" ]; then
    set +u
    # shellcheck disable=SC1090
    . "$NVM_HOME/nvm.sh"
    set -u
  fi
fi

echo "============================================================"
echo "  TradeResearchOS - Local Research Workbench Launcher"
echo "============================================================"
echo ""

if ! command -v node >/dev/null 2>&1; then
  echo "[Error] Node.js was not found on this computer."
  echo "        Please install Node.js 22.13 or newer (22 LTS / 24 LTS) from:"
  echo "        https://nodejs.org/"
  exit 1
fi

if ! node -e "const v=process.versions.node.split('.').map(Number);process.exit((v[0]>22||(v[0]===22&&v[1]>=13))?0:1)"; then
  NODE_VER="$(node -v 2>/dev/null || echo unknown)"
  echo "[Error] Node.js 22.13 or newer is required (found ${NODE_VER})."
  echo "        Please update Node.js from: https://nodejs.org/"
  exit 1
fi

PROBE_PORT="$(node --env-file-if-exists=.env -e "const n=Number(process.env.PORT);process.stdout.write(String(Number.isInteger(n)?(Math.min(65535,Math.max(1,n))===n?n:3721):3721))" 2>/dev/null || echo 3721)"
APP_URL="http://127.0.0.1:${PROBE_PORT}"

open_browser() {
  if [ "${SRW_NO_OPEN:-}" != "" ]; then
    return 0
  fi
  if [ "$(uname -s)" = "Darwin" ] && command -v open >/dev/null 2>&1; then
    open "$1" >/dev/null 2>&1 || true
  elif command -v xdg-open >/dev/null 2>&1; then
    xdg-open "$1" >/dev/null 2>&1 || true
  fi
}

if node -e "fetch('http://127.0.0.1:'+process.argv[1]+'/api/health',{signal:AbortSignal.timeout(1000)}).then(function(r){return r.ok?r.text():''}).then(function(t){process.exit(t.includes('buildInfo')?0:1)}).catch(function(){process.exit(1)})" "$PROBE_PORT"; then
  echo "TradeResearchOS is already running at ${APP_URL}"
  open_browser "$APP_URL"
  exit 0
fi

if [ "$FORCE_REINSTALL" -eq 1 ] || [ ! -f "node_modules/vite/bin/vite.js" ] || [ ! -f "node_modules/react/package.json" ]; then
  echo "[1/3] Installing dependencies (first run may take 1-2 minutes)..."
  if [ -f "package-lock.json" ]; then
    npm ci --no-audit --no-fund || npm install --no-audit --no-fund
  else
    npm install --no-audit --no-fund
  fi
fi

if [ "$FORCE_REBUILD" -eq 1 ] || [ ! -f "dist/index.html" ]; then
  echo "[2/3] Building frontend bundle..."
  npm run build
fi

echo "[3/3] Starting local server at ${APP_URL} ..."
echo "      Leave this window open while using the app."
echo "      Press Ctrl+C or close this window to stop."
echo ""

WATCHER_PID=""
cleanup() {
  if [ -n "$WATCHER_PID" ]; then
    kill "$WATCHER_PID" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

if [ "${SRW_NO_OPEN:-}" = "" ]; then
  (
    i=0
    while [ "$i" -lt 45 ]; do
      if node -e "fetch('http://127.0.0.1:'+process.argv[1]+'/api/health',{signal:AbortSignal.timeout(1000)}).then(function(r){return r.ok?r.text():''}).then(function(t){process.exit(t.includes('buildInfo')?0:1)}).catch(function(){process.exit(1)})" "$PROBE_PORT"; then
        open_browser "$APP_URL"
        exit 0
      fi
      sleep 1
      i=$((i + 1))
    done
  ) &
  WATCHER_PID=$!
fi

node --env-file-if-exists=.env server/index.cjs
