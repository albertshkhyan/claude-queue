#!/usr/bin/env bash
# Claude Queue installer — idempotent. Safe to re-run.
#   ./install.sh              install/refresh CLI, skill and hooks
#   ./install.sh --no-hooks   skip ~/.claude/settings.json hook registration
# Never enables login startup (use `cq launchd install` explicitly).
set -euo pipefail

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET="${CQ_INSTALL_DIR:-$HOME/Developer/claude-queue}"
CLAUDE_DIR="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
BIN_DIR="${CQ_BIN_DIR:-$HOME/.local/bin}"
WITH_HOOKS=1
for a in "$@"; do
  case "$a" in
    --no-hooks) WITH_HOOKS=0 ;;
    -h|--help) sed -n '2,6p' "$0"; exit 0 ;;
    *) echo "unknown option: $a" >&2; exit 2 ;;
  esac
done

say() { printf '\033[1m==>\033[0m %s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

command -v node >/dev/null || die "node not found (need Node.js >= 22.5)"
node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=5)?0:1)' \
  || die "Node.js $(node -v) is too old; need >= 22.5 (node:sqlite)"
command -v npm >/dev/null || die "npm not found"
command -v claude >/dev/null || echo "warning: 'claude' CLI not on PATH; set it later with: cq settings claudeBin '\"/path/to/claude\"'"

if [ "$SRC" != "$TARGET" ]; then
  say "copying to $TARGET"
  mkdir -p "$TARGET"
  # Copy sources only; never touch the data dir (~/.claude-queue).
  (cd "$SRC" && tar --exclude=node_modules --exclude=dist --exclude=.git -cf - .) | (cd "$TARGET" && tar -xf -)
fi
cd "$TARGET"

say "installing build dependencies (typescript only)"
if [ -f package-lock.json ]; then npm ci --silent --no-audit --no-fund; else npm install --silent --no-audit --no-fund; fi
say "building"
npm run --silent build
chmod +x bin/cq

say "linking cq into $BIN_DIR"
mkdir -p "$BIN_DIR"
ln -sf "$TARGET/bin/cq" "$BIN_DIR/cq"
case ":$PATH:" in *":$BIN_DIR:"*) ;; *) echo "note: $BIN_DIR is not on your PATH. Add to ~/.zshrc:  export PATH=\"$BIN_DIR:\$PATH\"" ;; esac

say "installing /queue skill into $CLAUDE_DIR/skills/queue"
mkdir -p "$CLAUDE_DIR/skills/queue"
if [ -f "$CLAUDE_DIR/skills/queue/SKILL.md" ] && ! grep -q "Claude Queue" "$CLAUDE_DIR/skills/queue/SKILL.md"; then
  BK="$HOME/.claude-queue/backups/SKILL.md.$(date +%Y%m%d%H%M%S)"
  mkdir -p "$HOME/.claude-queue/backups"; cp "$CLAUDE_DIR/skills/queue/SKILL.md" "$BK"
  echo "existing different /queue skill backed up to $BK"
fi
cp skill/queue/SKILL.md "$CLAUDE_DIR/skills/queue/SKILL.md"

CQ="$TARGET/bin/cq"
if [ "$WITH_HOOKS" = 1 ]; then
  say "registering hooks (existing hooks are preserved, settings.json is backed up first)"
  "$CQ" hooks install
else
  echo "skipped hooks (interactive-session detection and /queue interception stay off)"
fi

say "doctor"
"$CQ" doctor || true

cat <<MSG

Installed.
  Start the worker:     cq start
  Queue a task:         cq "Improve the keyboard animations"     (from inside a project folder)
  In Claude Code:       /queue Improve the keyboard animations
  Dashboard:            cq dashboard
  Optional login item:  cq launchd install
Restart open Claude Code sessions (terminal, VS Code, Cursor) so the hooks and skill load.
MSG
