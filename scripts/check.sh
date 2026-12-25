#!/usr/bin/env bash
# Run every lint, type check, build and test in the repo at the same time:
#   scripts/check.sh              everything
#   scripts/check.sh python lint  only the checks whose name contains a word
#
# Prints one line per check, and the output of the ones that failed. Exits 1 if
# any failed. A check whose dependencies are not installed counts as failed, so
# a green result always means everything asked for really ran.
#
# Written for bash 3.2, the version macOS ships.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LOGS="$(mktemp -d)"
trap 'rm -rf "$LOGS"' EXIT
FILTERS=("$@")
NAMES=()
PIDS=()

PY="$ROOT/.venv/bin/python"
[ -x "$PY" ] || PY=python3

wanted() {
  [ "${#FILTERS[@]}" -eq 0 ] && return 0
  local word
  for word in "${FILTERS[@]}"; do
    case "$1" in *"$word"*) return 0 ;; esac
  done
  return 1
}

# check <name> <folder> <command...>
check() {
  local name="$1" dir="$2"
  shift 2
  wanted "$name" || return 0
  (
    cd "$ROOT/$dir" || exit 1
    SECONDS=0
    "$@"
    code=$?
    echo "$SECONDS" > "$LOGS/$name.time"
    exit "$code"
  ) > "$LOGS/$name" 2>&1 &
  NAMES+=("$name")
  PIDS+=("$!")
}

python_tests() {
  # Many tests mostly wait on child processes, so spreading them out pays off.
  if "$PY" -c "import xdist" 2>/dev/null; then
    "$PY" -m pytest -q -n 4 test_*.py
  else
    "$PY" -m pytest -q test_*.py
  fi
}

# Self-checks are plain scripts that exit non-zero on failure. Patterns arrive
# quoted and expand here, because only here is the folder the right one.
self_checks() {
  local pattern file failed=0
  for pattern in "$@"; do
    for file in $pattern; do
      node "$file" || { echo "FAILED: $file"; failed=1; }
    done
  done
  return "$failed"
}

SECONDS=0
check python-tests . python_tests
check dashboard-lint dashboard npm run --silent lint
check dashboard-build dashboard npm run --silent build
check dashboard-tests dashboard self_checks src/analyticsSanitizer.selfcheck.mjs \
  src/lib/projectHistory.test.mjs src/lib/postVideoJob.test.mjs "src/components/editor/*.selfcheck.mjs"
check remotion-types remotion npm run --silent build
check remotion-tests remotion self_checks "src/lib/*.selfcheck.ts"
check render-types render-service npx --no-install tsc --noEmit
check render-tests render-service npm test --silent
check render-proxy-tests render-service npx --no-install tsx src/source-proxy.selfcheck.ts
check electron-tests electron self_checks "./*.selfcheck.js"
# One file at a time with plain node. Under `node --test` the packaging tool's
# own output sometimes garbles the runner's messages and a passing file fails.
check electron-node-tests electron self_checks "./*.test.js" "./*.test.cjs"

if [ "${#PIDS[@]}" -eq 0 ]; then
  echo "No check matches: $*"
  exit 1
fi

failed=0
for i in "${!PIDS[@]}"; do
  name="${NAMES[$i]}"
  if wait "${PIDS[$i]}"; then
    echo "ok    $name ($(cat "$LOGS/$name.time" 2>/dev/null)s)"
  else
    failed=1
    echo "FAIL  $name"
    tail -n 60 "$LOGS/$name"
  fi
done

echo "Finished in ${SECONDS}s"
exit "$failed"
