#!/bin/bash
# Switch this Mac to full-CDP mode (or back with --undo). Restarts Chrome once.
# CBB_BROWSER=brave does the same for Brave (data in ~/BraveData, a second bridge on port 18766).
#
# Chrome 136+ refuses the debugging pipe on its default data dir, and on anything that resolves to
# it, so the data moves to ~/ChromeData (a rename on the same disk, instant) and the default path
# becomes a symlink to it: a Dock or Finder launch still opens the same profiles and logins. The
# holder then owns Chrome over the pipe, and the daemon drives every profile with no extension.
# Open tabs come back: restore-on-startup is set while Chrome is closed.
set -uo pipefail
[ "$(uname -s)" = Darwin ] || { echo "full-cdp: run it on the Mac" >&2; exit 2; }
SRC=$(cd "$(dirname "$0")/.." && pwd)
. "$SRC/bin/browser.sh"
U=$(id -u)

quit_chrome() {
  osascript -e "tell application \"$APP_NAME\" to quit" 2>/dev/null
  for _ in $(seq 1 40); do pgrep -x "$APP_NAME" >/dev/null || return 0; sleep 0.5; done
  return 1
}

undo() {
  launchctl bootout "gui/$U/$LABEL.chrome" 2>/dev/null
  launchctl bootout "gui/$U/$LABEL" 2>/dev/null
  pkill -f "user-data-dir=$DATA" 2>/dev/null
  for _ in $(seq 1 20); do pgrep -f "user-data-dir=$DATA" >/dev/null || break; sleep 0.5; done
  if [ -L "$DEFAULT" ] && [ -d "$DATA" ] && [ ! -L "$DATA" ]; then rm -f "$DEFAULT" && mv "$DATA" "$DEFAULT"; fi
  if [ "${CBB_BROWSER:-chrome}" = chrome ]; then
    "$SRC/bin/install.sh" >/dev/null   # back to the extension-mode daemon
  else
    # A second instance has no extension mode: remove its jobs, or the next login starts a holder on a missing dir.
    rm -f "$HOME/Library/LaunchAgents/$LABEL.plist" "$HOME/Library/LaunchAgents/$LABEL.chrome.plist"
  fi
  open -a "$APP_NAME"
  echo "full-cdp: back to extension mode, data at the default path, Chrome reopened"
}

if [ "${1:-}" = --undo ]; then
  quit_chrome || true
  undo
  exit 0
fi

if [ -L "$DEFAULT" ] && [ -d "$DATA" ]; then
  echo "full-cdp: already in full-CDP mode; reinstalling the jobs"
  exec "$SRC/bin/install.sh"
fi
[ -e "$DATA" ] && { echo "full-cdp: $DATA exists and is not ours; not touching anything" >&2; exit 1; }

quit_chrome || { echo "full-cdp: Chrome did not quit; nothing changed" >&2; exit 1; }
for prefs in "$DEFAULT"/*/Preferences; do
  /usr/bin/python3 -c 'import json,sys;p=sys.argv[1];d=json.load(open(p));d.setdefault("session",{})["restore_on_startup"]=1;json.dump(d,open(p,"w"))' "$prefs" 2>/dev/null
done
mv "$DEFAULT" "$DATA" || { open -a "$APP_NAME"; echo "full-cdp: move failed; nothing changed" >&2; exit 1; }
ln -s "$DATA" "$DEFAULT"

mv -f "$HOME_DIR/daemon.log" "$HOME_DIR/daemon.log.1" 2>/dev/null   # the success check reads only this run
"$SRC/bin/install.sh" || { echo "full-cdp: install failed; undoing" >&2; undo; exit 1; }
# One real connect proves it end to end, and asks the holder to open the browser (it opens one by itself only
# right after login). A log line alone was not enough: the daemon connects to the holder on the first chat.
NAME=$(/usr/bin/python3 -c 'import json,sys; print(next(iter(json.load(open(sys.argv[1])))))' "$HOME_DIR/profiles.json")
ok=0
for _ in $(seq 1 6); do
  /opt/homebrew/bin/node -e '
    const ws = new WebSocket(process.argv[1]);
    setTimeout(() => process.exit(1), 20000);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: "Browser.getVersion" }));
    ws.onmessage = (e) => { const m = JSON.parse(String(e.data)); if (m.id === 1 && m.result) { console.log(m.result.product); process.exit(0); } };
    ws.onerror = () => process.exit(1);' "ws://127.0.0.1:$PORT/cdp/$NAME?client=full-cdp-check" && { ok=1; break; }
  sleep 5
done
if [ "$ok" != 1 ]; then
  echo "full-cdp: a connect to $NAME never got an answer; undoing" >&2
  tail -5 "$HOME_DIR/holder.log" "$HOME_DIR/daemon.log" >&2
  undo
  exit 1
fi
echo "full-cdp: on. Chrome is held over the trusted pipe; every pw-* profile works with no extension."
