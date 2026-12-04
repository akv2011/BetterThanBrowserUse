# Sourced by full-cdp.sh, install.sh and use-bridge.sh: which browser this bridge instance holds.
# CBB_BROWSER=brave runs a second, separate instance for Brave (its own holder, daemon, port and
# state dir) next to Chrome's; the default is Chrome. Both run the same installed code.
APP_DIR="$HOME/.chrome-profile-bridge/app"
case "${CBB_BROWSER:-chrome}" in
  chrome)
    APP_NAME="Google Chrome"
    DEFAULT="$HOME/Library/Application Support/Google/Chrome"
    DATA="$HOME/ChromeData"
    HOME_DIR="$HOME/.chrome-profile-bridge"
    LABEL=local.chrome-profile-bridge
    PORT=18765 ;;
  brave)
    APP_NAME="Brave Browser"
    DEFAULT="$HOME/Library/Application Support/BraveSoftware/Brave-Browser"
    DATA="$HOME/BraveData"
    HOME_DIR="$HOME/.chrome-profile-bridge/brave"
    LABEL=local.chrome-profile-bridge.brave
    PORT=18766 ;;
  *) echo "CBB_BROWSER must be chrome or brave" >&2; exit 2 ;;
esac
BINARY="/Applications/$APP_NAME.app/Contents/MacOS/$APP_NAME"
