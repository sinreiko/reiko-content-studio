#!/bin/bash
# Content Studio worker installer for macOS.
#   Install / update:  curl -fsSL https://raw.githubusercontent.com/sinreiko/reiko-content-studio/main/worker/install.sh | bash
#   Remove:            curl -fsSL https://raw.githubusercontent.com/sinreiko/reiko-content-studio/main/worker/install.sh | bash -s uninstall
set -euo pipefail

REPO_RAW="https://raw.githubusercontent.com/sinreiko/reiko-content-studio/main/worker"
DIR="$HOME/content-studio-worker"
LABEL="com.contentstudio.worker"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG="$HOME/Library/Logs/content-studio-worker.log"
DOMAIN="gui/$(id -u)"

say()  { printf '\033[1m%s\033[0m\n' "$*"; }
fail() { printf '\033[31m%s\033[0m\n' "$*" >&2; exit 1; }

if [ "${1:-}" = "uninstall" ]; then
  launchctl bootout "$DOMAIN" "$PLIST" 2>/dev/null || true
  rm -f "$PLIST"
  rm -rf "$DIR" "$HOME/.content-studio"   # includes saved Instagram/TikTok tokens
  say "Removed the Content Studio worker."
  exit 0
fi

[ "$(uname)" = "Darwin" ] || fail "This installer is for macOS."

# --- what it needs ---------------------------------------------------------
NODE="$(command -v node || true)"
[ -n "$NODE" ] || fail "Node.js isn't installed. Get the LTS version from https://nodejs.org, then run this again."
"$NODE" -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>18||(a===18&&b>=17)?0:1)' \
  || fail "Node.js $("$NODE" -v) is too old. Install the LTS version from https://nodejs.org."
NPM="$(dirname "$NODE")/npm"; [ -x "$NPM" ] || NPM="$(command -v npm)"

CLAUDE="$(command -v claude || true)"
for c in "$HOME/.local/bin/claude" "$HOME/.claude/local/claude" /opt/homebrew/bin/claude /usr/local/bin/claude; do
  [ -n "$CLAUDE" ] && break
  [ -x "$c" ] && CLAUDE="$c"
done
[ -n "$CLAUDE" ] || fail "Claude Code isn't installed. Install it (https://code.claude.com/docs/en/quickstart), run 'claude' once to log in with your Claude account, then run this again."

# --- files -------------------------------------------------------------------
say "Installing into $DIR"
mkdir -p "$DIR" "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
curl -fsSL "$REPO_RAW/studio-worker.mjs" -o "$DIR/studio-worker.mjs"
curl -fsSL "$REPO_RAW/package.json"      -o "$DIR/package.json"
curl -fsSL "$REPO_RAW/post.mjs"          -o "$DIR/post.mjs"
curl -fsSL "$REPO_RAW/formats.mjs"       -o "$DIR/formats.mjs"
(cd "$DIR" && "$NPM" install --omit=dev --no-audit --no-fund --loglevel=error)

# --- sign in once (password is used once and not saved) ---------------------
if [ ! -s "$HOME/.content-studio/session.json" ] || [ "${RELOGIN:-}" = "1" ]; then
  say "Sign in with your Content Studio email and password (the same as on the website)."
  read -r -p "Email: " STUDIO_EMAIL < /dev/tty
  read -r -s -p "Password (hidden): " STUDIO_PASSWORD < /dev/tty; echo
  STUDIO_EMAIL="$STUDIO_EMAIL" STUDIO_PASSWORD="$STUDIO_PASSWORD" "$NODE" "$DIR/studio-worker.mjs" login || fail "Sign-in didn't work. Run the installer again."
  unset STUDIO_PASSWORD
fi

# --- keep it running in the background (starts at login, restarts if it stops) ---
PATH_FOR_AGENT="$(dirname "$NODE"):$(dirname "$CLAUDE"):/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array><string>$NODE</string><string>$DIR/studio-worker.mjs</string><string>run</string></array>
  <key>WorkingDirectory</key><string>$DIR</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>$PATH_FOR_AGENT</string>
    <key>CLAUDE_BIN</key><string>$CLAUDE</string>
    <key>HOME</key><string>$HOME</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>$LOG</string>
  <key>StandardErrorPath</key><string>$LOG</string>
</dict>
</plist>
EOF
launchctl bootout "$DOMAIN" "$PLIST" 2>/dev/null || true
launchctl bootstrap "$DOMAIN" "$PLIST"

say "Done. Your Mac now drafts Content Studio posts with Claude Code."
echo "  - The site shows 'Mac online' within a minute."
echo "  - It runs whenever you're logged in and the Mac is awake."
echo "  - Log: $LOG   (open it with: open -a Console \"$LOG\")"
echo "  - Connect Instagram: cd ~/content-studio-worker && node studio-worker.mjs connect-instagram"
echo "  - Connect TikTok:    cd ~/content-studio-worker && node studio-worker.mjs connect-tiktok"
echo "  - Remove: curl -fsSL $REPO_RAW/install.sh | bash -s uninstall"
