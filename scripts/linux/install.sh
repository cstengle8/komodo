#!/usr/bin/env bash
# Installs @NAME@ on Linux: Debian, Ubuntu, Arch, SteamOS and most others.
# Everything goes in your home folder, so there's no password, it survives
# SteamOS updates, and the browser can update itself.
#
#   install:  curl -fsSL https://github.com/@REPO@/releases/download/linux/install.sh | bash
#   remove:   @BIN@ --uninstall   (keeps your profile, notes and tables)
set -euo pipefail

NAME="@NAME@"
BIN="@BIN@"
FROM="${KOMODO_FROM:-https://github.com/@REPO@/releases/download/linux}"

DATA="${XDG_DATA_HOME:-$HOME/.local/share}"
BASE="$DATA/$BIN"
APP="$BASE/app"
LAUNCHER="$HOME/.local/bin/$BIN"
MENU="$DATA/applications/$BIN.desktop"
ICONS="$DATA/icons/hicolor"
WORK=""

say() { printf '%s\n' "$@"; }
stop() { printf '\n%s\n' "$*" >&2; exit 1; }
trap '[ -z "$WORK" ] || rm -rf "$WORK"' EXIT

# Asks on the terminal even while this script itself arrives through a pipe.
# With nobody there to answer, it's a no.
yes_to() {
  local answer=""
  [ "${KOMODO_YES:-}" = 1 ] && return 0
  { exec 3<>/dev/tty; } 2>/dev/null || return 1
  printf '%s [Y/n] ' "$1" >&3
  read -r answer <&3 || answer=n
  exec 3>&-
  [[ "$answer" =~ ^([Yy].*)?$ ]]
}

running() {
  local exe
  for exe in /proc/[0-9]*/exe; do
    case "$(readlink "$exe" 2>/dev/null || true)" in "$APP/$BIN" | "$APP/$BIN-bin") return 0 ;; esac
  done
  return 1
}

refresh_menus() {
  touch "$ICONS" 2>/dev/null || true
  if command -v update-desktop-database >/dev/null; then update-desktop-database -q "$DATA/applications" || true; fi
  if command -v gtk-update-icon-cache >/dev/null; then gtk-update-icon-cache -qtf "$ICONS" 2>/dev/null || true; fi
}

fetch() { # name, file, [show progress]
  if [[ "$FROM" == /* && "$1" != https://* ]]; then
    cp "$FROM/$1" "$2"
  else
    local url="$1"
    [[ "$url" == https://* ]] || url="$FROM/$1"
    curl -fL --retry 3 --proto '=https' "${3:--sS}" -o "$2" "$url"
  fi
}

# Ubuntu blocks part of every browser's sandbox unless the browser is on a list.
allow_sandbox() {
  local rule="/etc/apparmor.d/$BIN" switch=/proc/sys/kernel/apparmor_restrict_unprivileged_userns
  [ "$(cat "$switch" 2>/dev/null || echo 0)" = 1 ] || return 0
  # Only someone who can change the rule gets asked.
  command -v sudo >/dev/null || return 0
  if [ -e "$rule" ] && grep -qsF "\"$APP/" "$rule"; then return 0; fi
  # The path goes into a system file, so nothing odd gets in with it.
  [[ "$APP" =~ ^[A-Za-z0-9_./@\ -]+$ ]] || return 0
  say "" "Ubuntu turns off part of a browser's sandbox (what keeps a bad website away" \
    "from your files) unless the browser is on its list. Adding it takes your password, once."
  if yes_to "Add $NAME to that list?"; then
    if sudo tee "$rule" >/dev/null <<RULE && sudo apparmor_parser -r "$rule"; then
# Lets $NAME use its full sandbox. Added by its installer.
abi <abi/4.0>,
include <tunables/global>
profile $BIN "$APP/{$BIN,$BIN-bin,updater}" flags=(unconfined) {
  userns,
  include if exists <local/$BIN>
}
RULE
      say "Done."
    else
      say "That didn't work. $NAME still runs, just with part of the sandbox off."
    fi
  else
    say "Skipped. $NAME still runs, just with part of the sandbox off. Run this again to add it."
  fi
}

remove() {
  running && stop "$NAME is open. Close it first, then run this again."
  [ -d "$APP" ] || stop "$NAME isn't installed here."
  rm -rf "${APP:?}" "$BASE/uninstall.sh"
  rmdir "$BASE" 2>/dev/null || true
  rm -f "$LAUNCHER" "$MENU" "$ICONS"/*/apps/"$BIN"-{smoke,teal,amber}.png
  refresh_menus
  say "$NAME is removed. Your profile, notes and tables are still there."
  [ ! -e "/etc/apparmor.d/$BIN" ] || say "One leftover needs your password: sudo rm /etc/apparmor.d/$BIN"
}

install_it() {
  [ "$(id -u)" != 0 ] || [ "${KOMODO_ROOT:-}" = 1 ] || stop "Run this as yourself, without sudo."
  [ "$(uname -s)-$(uname -m)" = Linux-x86_64 ] || stop "This needs 64-bit Linux on an Intel or AMD processor."
  local tool
  for tool in curl tar xz sha512sum; do
    command -v "$tool" >/dev/null || stop "This needs '$tool'. Install it (it may be in a package called xz-utils or coreutils), then try again."
  done
  running && stop "$NAME is open. Close it first, then run this again."

  mkdir -p "$BASE" "$HOME/.local/bin" "$DATA/applications"
  WORK="$(mktemp -d "$BASE/.new.XXXXXX")" # same disk, so putting it in place is instant

  # Line 1: version. Line 2: address. Line 3: SHA-512.
  fetch version.txt "$WORK/version" || stop "Couldn't reach GitHub. Check your connection and try again."
  local version url sum
  { read -r version; read -r url; read -r sum; } < "$WORK/version" || true
  [[ "$version" =~ ^[0-9.]+$ && "$sum" =~ ^[0-9a-f]{128}$ ]] || stop "The download page didn't make sense. Try again later."
  say "Downloading $NAME $version..."
  fetch "$url" "$WORK/app.tar.xz" --progress-bar || stop "The download didn't finish. Try again."
  printf '%s  %s\n' "$sum" "$WORK/app.tar.xz" | sha512sum -c --quiet - >/dev/null 2>&1 || stop "The download was damaged on the way. Try again."

  say "Installing..."
  mkdir "$WORK/out"
  tar -xJf "$WORK/app.tar.xz" -C "$WORK/out" --no-same-owner
  [ -x "$WORK/out/$BIN/$BIN" ] || stop "The download is missing the program."
  if [ -d "$APP" ]; then mv "$APP" "$WORK/old"; fi
  mv "$WORK/out/$BIN" "$APP"

  local pic size
  for pic in "$APP"/distribution/logos/"$BIN"-*.png; do
    [ -e "$pic" ] || continue
    size="${pic##*-}"; size="${size%.png}"
    mkdir -p "$ICONS/${size}x$size/apps"
    install -m 644 "$pic" "$ICONS/${size}x$size/apps/$(basename "${pic%-*}").png"
  done

  cat > "$LAUNCHER" <<RUN
#!/bin/sh
# Starts $NAME. Made by its installer.
if [ "\$1" = --uninstall ]; then exec bash "$BASE/uninstall.sh" --uninstall; fi
# So "make it my default browser" points here.
export MOZ_APP_LAUNCHER="$LAUNCHER"
# Steam adds its in-game overlay to everything it starts, which browsers trip over.
if [ -n "\$SteamGameId" ]; then unset LD_PRELOAD; fi
exec "$APP/$BIN" "\$@"
RUN
  chmod 755 "$LAUNCHER"
  fetch install.sh "$BASE/uninstall.sh" || true

  # Keep the logo picked in Settings when installing again.
  local icon
  icon="$(sed -n "s/^Icon=\($BIN-[a-z]*\)\$/\1/p" "$MENU" 2>/dev/null | head -n 1 || true)"
  # Quotes only when needed: with them, "make it my default browser" doesn't
  # recognize this entry and adds a second one.
  local run="$LAUNCHER"
  [[ "$run" =~ ^[A-Za-z0-9_./@+-]+$ ]] || run="\"$run\""
  local mime="text/html;text/xml;application/xhtml+xml;application/pdf;x-scheme-handler/http;x-scheme-handler/https;"
  cat > "$WORK/menu" <<MENU
[Desktop Entry]
Version=1.0
Type=Application
Name=$NAME
GenericName=Web Browser
Comment=Browse the web
Exec=$run %u
TryExec=$LAUNCHER
Icon=${icon:-$BIN-smoke}
Terminal=false
StartupNotify=true
StartupWMClass=$BIN
Categories=Network;WebBrowser;
Keywords=Internet;WWW;Browser;Web;Notes;
MimeType=$mime
Actions=new-window;new-private-window;

[Desktop Action new-window]
Name=New window
Exec=$run --new-window

[Desktop Action new-private-window]
Name=New private window
Exec=$run --private-window
MENU
  chmod 755 "$WORK/menu" # Steam only takes ones that can run
  mv "$WORK/menu" "$MENU"
  refresh_menus
  allow_sandbox

  # Steam Deck: Gaming Mode only shows what's in the Steam library.
  if command -v steamos-add-to-steam >/dev/null && yes_to "Add it to Steam, so it's there in Gaming Mode too?"; then
    steamos-add-to-steam "$MENU" || say "Steam didn't take it. In Steam: Games > Add a Non-Steam Game > $NAME."
  fi

  say "" "$NAME $version is installed. It's in your app menu, and it updates itself."
  say "To remove it: $LAUNCHER --uninstall"
}

main() {
  case "${1:-}" in
    --uninstall) remove ;;
    "") install_it ;;
    *) stop "I don't know '$1'. Leave it out to install, or use --uninstall." ;;
  esac
}
# On the last line, so half a download never runs.
main "$@"
