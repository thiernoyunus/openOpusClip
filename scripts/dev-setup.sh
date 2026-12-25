#!/usr/bin/env bash
# Get a fresh checkout (or worktree) ready to run and test, in one command:
#   scripts/dev-setup.sh
#
# Installs the Python packages into .venv and the four npm folders, all at the
# same time. Anything already installed for the current lock file is skipped, so
# running it again takes about a second.
#
# Written for bash 3.2, the version macOS ships.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LOGS="$(mktemp -d)"
trap 'rm -rf "$LOGS"' EXIT
NAMES=()
PIDS=()

# The stamp lives inside the folder it describes, so wiping node_modules or
# .venv also forgets that it was installed.
stamp() { cat "$@" | cksum; }

setup_python() {
  cd "$ROOT" || return 1
  local want
  want="$(stamp requirements.txt requirements-runtime.txt scripts/dev-setup.sh)"
  if [ "$(cat .venv/.setup-stamp 2>/dev/null)" = "$want" ]; then
    echo "already installed"
    return 0
  fi
  if command -v uv >/dev/null 2>&1; then
    [ -x .venv/bin/python ] || uv venv --python 3.11 .venv || return 1
    # requirements.txt adds the PyTorch index. pip looks at every index for the
    # best version; uv stops at the first one unless told to do the same.
    uv pip install --python .venv/bin/python --index-strategy unsafe-best-match \
      -r requirements.txt pytest pytest-xdist || return 1
  else
    [ -x .venv/bin/python ] || python3.11 -m venv .venv || return 1
    .venv/bin/python -m pip install -r requirements.txt pytest pytest-xdist || return 1
  fi
  echo "$want" > .venv/.setup-stamp
}

setup_npm() {
  cd "$ROOT/$1" || return 1
  local want
  want="$(stamp package.json package-lock.json)"
  if [ "$(cat node_modules/.setup-stamp 2>/dev/null)" = "$want" ]; then
    echo "already installed"
    return 0
  fi
  npm ci --no-audit --no-fund --prefer-offline || return 1
  echo "$want" > node_modules/.setup-stamp
}

start() {
  local name="$1"
  shift
  ("$@") > "$LOGS/$name" 2>&1 &
  NAMES+=("$name")
  PIDS+=("$!")
}

SECONDS=0
start python setup_python
for dir in dashboard remotion render-service electron; do
  start "$dir" setup_npm "$dir"
done

failed=0
for i in "${!PIDS[@]}"; do
  name="${NAMES[$i]}"
  if wait "${PIDS[$i]}"; then
    if grep -qx "already installed" "$LOGS/$name"; then
      echo "ok    $name (already installed)"
    else
      echo "ok    $name"
    fi
  else
    failed=1
    echo "FAIL  $name"
    tail -n 30 "$LOGS/$name"
  fi
done

echo "Finished in ${SECONDS}s"
command -v uv >/dev/null 2>&1 || echo "Tip: with uv installed (https://docs.astral.sh/uv/) the Python part is several times faster."
exit "$failed"
