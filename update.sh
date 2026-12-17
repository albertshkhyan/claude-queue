#!/usr/bin/env bash
# Rebuild and refresh skill/hooks after pulling new code. Restarts the worker only if it was running.
set -euo pipefail
TARGET="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$TARGET"
if [ -d .git ]; then git pull --ff-only; else echo "not a git checkout: copy the new version over $TARGET (keep ~/.claude-queue), then re-run this script"; fi
WAS_RUNNING=0
if [ -f dist/src/cli.js ] && ./bin/cq worker status | grep -q online; then WAS_RUNNING=1; ./bin/cq worker stop; sleep 3; fi
./bin/cq backup 2>/dev/null || true
./install.sh "$@"
[ "$WAS_RUNNING" = 1 ] && ./bin/cq start || true
