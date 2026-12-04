#!/bin/bash
# Install or update chrome-profile-bridge on this Mac. Safe to run again: it updates in place.
#
#   ~/.chrome-profile-bridge/app        the daemon (launchd job local.chrome-profile-bridge), and in
#                                       full-CDP mode the Chrome holder (local.chrome-profile-bridge.chrome)
#   ~/.chrome-profile-bridge/extension  the unpacked extension (extension mode only)
#   ~/.chrome-profile-bridge/profiles.json   profile name -> Chrome profile dir
#   ~/.local/bin/cbb-mcp                the MCP launcher
#
# Two modes, picked from disk:
#   full-CDP  ~/ChromeData is Chrome's data dir (bin/full-cdp.sh moved it there). A tiny holder owns
#             Chrome over the trusted debugging pipe; the daemon drives every profile with no extension.
#   extension otherwise: each profile loads the unpacked extension once.
# Updates need no clicks: the post-commit hook runs bin/ship.sh, and the daemon restarts itself on
# the new code once idle. The holder is never restarted for an update, so your browser stays open.
set -euo pipefail
[ "$(uname -s)" = Darwin ] || { echo "install: macOS only (Chrome and launchd)" >&2; exit 2; }

SRC=$(cd "$(dirname "$0")/.." && pwd)
. "$SRC/bin/browser.sh"   # CBB_BROWSER=brave installs a second instance for Brave instead (full-CDP only)
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
NODE=/opt/homebrew/bin/node   # the Homebrew symlink, never a Cellar path (it changes on upgrade)

rm -f "$APP_DIR/package-lock.json"   # makes ship.sh run npm ci once on install
"$SRC/bin/ship.sh"
# Every later commit ships itself to the running install.
printf '#!/bin/sh\nexec "$(git rev-parse --show-toplevel)/bin/ship.sh"\n' > "$(git -C "$SRC" rev-parse --git-common-dir)/hooks/post-commit"
chmod 755 "$(git -C "$SRC" rev-parse --git-common-dir)/hooks/post-commit"

mkdir -p -m 700 "$HOME_DIR" "$HOME/.local/bin"
if [ "${CBB_BROWSER:-chrome}" = brave ]; then
  [ -f "$HOME_DIR/profiles.json" ] || echo '{"pw-brave": "Default"}' > "$HOME_DIR/profiles.json"
else
  [ -f "$HOME_DIR/profiles.json" ] || cp "$SRC/profiles.json.example" "$HOME_DIR/profiles.json"
fi
install -m 755 "$SRC/bin/cbb-mcp" "$HOME/.local/bin/cbb-mcp"
# Clients started before the switch keep running `playwright-mcp --extension --profile-dir-name X`,
# which hangs waiting on Microsoft's extension. With a global @playwright/mcp, the shim takes its bin
# path and routes that call here; anything else passes through. `npm i -g @playwright/mcp` undoes it.
NPM_PREFIX=$(npm prefix -g 2>/dev/null || true)
if [ -n "$NPM_PREFIX" ] && [ -f "$NPM_PREFIX/lib/node_modules/@playwright/mcp/cli.js" ]; then
  rm -f "$NPM_PREFIX/bin/playwright-mcp" && install -m 755 "$SRC/bin/playwright-mcp-shim" "$NPM_PREFIX/bin/playwright-mcp"
fi

CHROME_DATA="$DATA"
FULL=0
[ -d "$DATA" ] && [ ! -L "$DATA" ] && [ -L "$DEFAULT" ] && FULL=1
[ "$FULL" = 1 ] || [ "${CBB_BROWSER:-chrome}" = chrome ] || { echo "install: $APP_NAME is not in full-CDP mode yet; run CBB_BROWSER=$CBB_BROWSER bin/full-cdp.sh" >&2; exit 1; }

plist() { # label, script, extra env (already-formatted <key>/<string> pairs), log basename
  cat > "$HOME/Library/LaunchAgents/$1.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$1</string>
  <key>ProgramArguments</key><array><string>$NODE</string><string>$APP_DIR/src/$2</string></array>
  <key>EnvironmentVariables</key><dict>
    <key>CBB_HOME</key><string>$HOME_DIR</string>
    <key>CBB_PORT</key><string>$PORT</string>
    <key>CBB_EXTENSION_DIR</key><string>$HOME_DIR/extension</string>$3
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>3</integer>
  <key>StandardErrorPath</key><string>$HOME_DIR/$4.log</string>
  <key>StandardOutPath</key><string>$HOME_DIR/$4.log</string>
</dict></plist>
EOF
}
U=$(id -u)
if [ "$FULL" = 1 ]; then
  rsync -a --delete --exclude '*.test.ts' "$SRC/extension/" "$HOME_DIR/extension/" 2>/dev/null || true
  PIPE_ENV="
    <key>CBB_CHROME_UDD</key><string>$CHROME_DATA</string>
    <key>CBB_CHROME_DIR</key><string>$CHROME_DATA</string>
    <key>CBB_CHROME_SOCKET</key><string>$HOME_DIR/chrome.sock</string>
    <key>CBB_CHROME_BIN</key><string>$BINARY</string>
    <key>CBB_DEFAULT_DIR</key><string>$DEFAULT</string>
    <key>CBB_CHROME_EXTRA</key><string>--disable-blink-features=AutomationControlled</string>"
  # --remote-debugging-pipe makes navigator.webdriver true in every tab, so Cloudflare's automatic check
  # never clears ("Just a moment" forever); this flag keeps it false.
  plist "$LABEL.chrome" holder.ts "$PIPE_ENV" holder
  plist "$LABEL" daemon.ts "$PIPE_ENV" daemon
  # Never restart a running holder: that closes Chrome. Start it only if it is not loaded.
  launchctl print "gui/$U/$LABEL.chrome" >/dev/null 2>&1 || launchctl bootstrap "gui/$U" "$HOME/Library/LaunchAgents/$LABEL.chrome.plist"
else
  mkdir -p -m 700 "$HOME_DIR/extension"
  rsync -a --delete --exclude '*.test.ts' "$SRC/extension/" "$HOME_DIR/extension/"
  launchctl bootout "gui/$U/$LABEL.chrome" 2>/dev/null || true
  rm -f "$HOME/Library/LaunchAgents/$LABEL.chrome.plist"
  plist "$LABEL" daemon.ts "" daemon
fi
launchctl bootout "gui/$U/$LABEL" 2>/dev/null || true
for _ in $(seq 1 30); do launchctl print "gui/$U/$LABEL" >/dev/null 2>&1 || break; sleep 0.3; done
for _ in $(seq 1 12); do launchctl bootstrap "gui/$U" "$PLIST" 2>/dev/null && break; sleep 0.5; done

for _ in $(seq 1 20); do curl -sf http://127.0.0.1:$PORT/status >/dev/null && break; sleep 0.25; done
curl -sf http://127.0.0.1:$PORT/status >/dev/null || { echo "install: the daemon did not start; see $HOME_DIR/daemon.log" >&2; exit 1; }
if [ "$FULL" = 1 ]; then
  echo "install: full-CDP mode, holder + daemon up on 127.0.0.1:$PORT, no extension needed"
else
  echo "install: extension mode, daemon up on 127.0.0.1:$PORT; load $HOME_DIR/extension in each profile (chrome://extensions, Developer mode, Load unpacked)"
fi
