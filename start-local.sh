#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PIDS=()

cleanup() {
  echo
  echo "Stopping OpenOpusClips..."
  for pid in "${PIDS[@]}"; do
    kill "$pid" 2>/dev/null || true
  done
}

trap cleanup EXIT INT TERM

if [ ! -d "$ROOT_DIR/.venv" ]; then
  echo "Missing .venv. Run: scripts/dev-setup.sh"
  exit 1
fi

mkdir -p "$ROOT_DIR/output"

"$ROOT_DIR/stop-local.sh"

echo "Starting backend on http://localhost:8000"
(
  cd "$ROOT_DIR"
  RENDER_SERVICE_URL=http://127.0.0.1:3100 exec "$ROOT_DIR/.venv/bin/python" -m uvicorn app:app --host 127.0.0.1 --port 8000
) &
PIDS+=("$!")

sleep 2

echo "Starting renderer on http://localhost:3100"
(
  cd "$ROOT_DIR/render-service"
  OUTPUT_DIR="${OPENSHORTS_OUTPUT_DIR:-$ROOT_DIR/output}" \
  REMOTION_BUNDLE_PATH="$ROOT_DIR/remotion" \
  PORT=3100 HOST=127.0.0.1 \
  exec npm run dev
) &
PIDS+=("$!")

sleep 2

echo "Starting dashboard on http://localhost:5175/#app"
(
  cd "$ROOT_DIR/dashboard"
  exec npm run dev -- --host 0.0.0.0 --port 5175 --strictPort
) &
PIDS+=("$!")

echo
echo "OpenOpusClips is starting. Open http://localhost:5175/#app"
echo "Press Ctrl+C here to stop everything."

wait
