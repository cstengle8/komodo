#!/usr/bin/env bash
# Runs inside a fresh Debian, Ubuntu or Arch: installs the browser, opens a page,
# picks another logo, updates over itself and removes it again.
set -euo pipefail
kind="$1"
if [ "$(id -u)" = 0 ]; then
  case "$kind" in
    debian | ubuntu)
      export DEBIAN_FRONTEND=noninteractive
      sound=libasound2; [ "$kind" != ubuntu ] || sound=libasound2t64
      apt-get update -q >/dev/null
      apt-get install -yq --no-install-recommends ca-certificates curl xz-utils libgtk-3-0 $sound libx11-xcb1 libxtst6 libdbus-1-3 desktop-file-utils xvfb imagemagick >/dev/null ;;
    arch) pacman -Syu --noconfirm --needed curl xz gtk3 alsa-lib libxt desktop-file-utils xorg-server-xvfb imagemagick >/dev/null ;;
  esac
  mkdir -p /tmp/.X11-unix && chmod 1777 /tmp/.X11-unix
  useradd -m tester
  exec su tester -c "BIN='$BIN' VERSION='$VERSION' bash '$0' '$kind'"
fi
cd
export KOMODO_FROM=/from XDG_RUNTIME_DIR="$HOME/run"
mkdir -m 700 "$XDG_RUNTIME_DIR"
fail() { echo "::error::$kind: $*"; exit 1; }
app="$HOME/.local/share/$BIN/app"
menu="$HOME/.local/share/applications/$BIN.desktop"
go="$HOME/.local/bin/$BIN"

bash < /from/install.sh
grep -qx "Version=$VERSION" "$app/application.ini" || fail "wrong version installed"
[ -f "$app/distribution/policies.json" ] || fail "default settings are missing"
desktop-file-validate "$menu" || fail "the app menu entry isn't right"
[ -f "$HOME/.local/share/icons/hicolor/128x128/apps/$BIN-smoke.png" ] || fail "the icon is missing"
mkdir -p p1 p2
echo "<title>t</title><body style='background:#0a0'><h1>It works" > page.html
timeout 120 "$go" --headless --profile "$HOME/p1" --screenshot "$HOME/page.png" "file://$HOME/page.html" || true
[ -s page.png ] || fail "the browser started but never drew a page"

Xvfb :9 -screen 0 1280x800x24 >/dev/null 2>&1 &
sleep 2
DISPLAY=:9 "$go" --profile "$HOME/p2" >/dev/null 2>&1 &
sleep 30
DISPLAY=:9 import -window root "/pics/$kind.png" || true
if bash < /from/install.sh >/dev/null 2>&1; then fail "it installed over a browser that was open"; fi
pkill -u "$(id -u)" -f "$app/$BIN" 2>/dev/null || kill %2
sleep 6

sed -i "s/^Icon=.*/Icon=$BIN-teal/" "$menu"
bash < /from/install.sh >/dev/null
grep -qx "Icon=$BIN-teal" "$menu" || fail "installing again forgot the logo"
"$go" --uninstall
[ ! -e "$app" ] && [ ! -e "$menu" ] && [ ! -e "$go" ] || fail "removing it left things behind"
[ -d "$HOME/p2" ] || fail "removing it took the profile along"
echo "$kind: installed, drew a page, installed again and removed."
