#!/usr/bin/env bash
# Claude Queue uninstaller.
#   ./uninstall.sh           remove hooks, skill, login item and the cq link (keeps tasks/logs and code)
#   ./uninstall.sh --purge   also delete ~/.claude-queue (tasks, logs, attachments) after making a backup copy
set -euo pipefail
TARGET="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CLAUDE_DIR="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
BIN_DIR="${CQ_BIN_DIR:-$HOME/.local/bin}"
PURGE=0; [ "${1:-}" = "--purge" ] && PURGE=1
CQ="$TARGET/bin/cq"

if [ -x "$CQ" ] && [ -f "$TARGET/dist/src/cli.js" ]; then
  "$CQ" worker stop || true
  "$CQ" hooks uninstall || true
  [ "$(uname)" = "Darwin" ] && "$CQ" launchd uninstall || true
  pkill -f "$TARGET/dist/src/dashboard/server.js" 2>/dev/null || true
fi
if [ -f "$CLAUDE_DIR/skills/queue/SKILL.md" ] && grep -q "Claude Queue" "$CLAUDE_DIR/skills/queue/SKILL.md"; then
  rm -f "$CLAUDE_DIR/skills/queue/SKILL.md"; rmdir "$CLAUDE_DIR/skills/queue" 2>/dev/null || true
  echo "removed /queue skill"
fi
if [ -L "$BIN_DIR/cq" ]; then rm -f "$BIN_DIR/cq"; echo "removed $BIN_DIR/cq"; fi
if [ "$PURGE" = 1 ] && [ -d "$HOME/.claude-queue" ]; then
  ARCHIVE="$HOME/claude-queue-data-$(date +%Y%m%d%H%M%S).tar.gz"
  tar -czf "$ARCHIVE" -C "$HOME" .claude-queue && rm -rf "$HOME/.claude-queue"
  echo "data archived to $ARCHIVE and removed"
fi
echo "Done. The code folder $TARGET was left in place; delete it yourself if you no longer need it."
