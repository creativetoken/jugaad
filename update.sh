#!/usr/bin/env bash
# Pull latest and rebuild everything (extension, daemon, CLI). Run from the repo root.
# Pass --restart to also restart an already-running daemon after the build.
set -e
cd "$(dirname "$0")"

echo "=== jugaad: pulling latest ==="
git pull

echo "=== jugaad: building extension ==="
npm install --silent
npm run build

echo "=== jugaad: building daemon ==="
(cd daemon && go build -o daemon .)

echo "=== jugaad: building CLI ==="
(cd cmd/jugaad && go build -o jugaad .)

echo
echo "Build complete."
echo "  - Reload the extension at chrome://extensions (dist/ may have changed)."
echo "  - Restart the daemon to run the new binary (pass --restart to do this automatically)."

if [ "$1" = "--restart" ]; then
  echo "=== jugaad: restarting daemon ==="
  if [ -x daemon/run.sh ]; then
    pkill -f "daemon/daemon$" 2>/dev/null || true
    sleep 1
    nohup ./daemon/run.sh >/dev/null 2>&1 &
    echo "Daemon restarted via daemon/run.sh (pid $!)."
  else
    echo "No daemon/run.sh found (that's where LLM_*/BIND_ADDR/API_TOKEN would be set)."
    echo "Restarting the bare binary instead — it will come up with defaults only."
    pkill -f "daemon/daemon$" 2>/dev/null || true
    sleep 1
    nohup ./daemon/daemon >/dev/null 2>&1 &
    echo "Daemon restarted (pid $!)."
  fi
fi
