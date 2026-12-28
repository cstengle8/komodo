#!/usr/bin/env bash
# The steps of the Linux build. .github/workflows/linux.yml calls them in order.
# It's separate from the Windows build on purpose: neither can hold up the other.
set -euo pipefail
cd "$(dirname "$0")/../.."
REPO_DIR="$PWD"
set -a; . ./config.env; set +a
export TARGET=linux
SRC="${SRC:-$HOME/firefox}"
OUT="$HOME/out"
keep() { echo "$1" >> "$GITHUB_ENV"; }
tell() { echo "$1" >> "$GITHUB_OUTPUT"; }

start() { # is there anything to build?
  local found last=""
  found="$(bash scripts/find_firefox.sh)"
  VERSION="$(sed -n 's/^version=//p' <<<"$found")"
  last="$(curl -fsSL "https://github.com/$GITHUB_REPOSITORY/releases/download/linux/version.txt" 2>/dev/null | head -n 1 || true)"
  echo "Newest Firefox: $VERSION. Last built for Linux: ${last:-nothing yet}."
  tell "tag=$(sed -n 's/^tag=//p' <<<"$found")"
  tell "version=$VERSION"
  tell "release=linux-v$VERSION-$GITHUB_RUN_NUMBER"
  if [ "$GITHUB_EVENT_NAME" != schedule ] || [ "$VERSION" != "$last" ]; then tell "build=true"; fi
}

room() {
  sudo rm -rf /usr/local/lib/android /usr/share/dotnet /opt/ghc /usr/local/.ghcup /usr/share/swift /usr/local/share/boost /opt/hostedtoolcache/CodeQL /usr/local/share/powershell /opt/google /opt/microsoft /opt/az /usr/lib/google-cloud-sdk /usr/lib/jvm /usr/local/aws-cli /usr/local/julia*
  sudo docker image prune -af >/dev/null 2>&1 || true
  { sudo fallocate -l 8G /swap2 && sudo chmod 600 /swap2 && sudo mkswap /swap2 >/dev/null && sudo swapon /swap2; } || true
  sudo apt-get update -q
  sudo apt-get install -yq librsvg2-bin python3-pil python3-yaml xz-utils
  keep "OBJ=$HOME/obj"
  df -h /
}

settings() { FAST="$1" SCCACHE_DIR="$HOME/profile" bash "$REPO_DIR/scripts/mozconfig.sh" > "$HOME/mozconfig"; }

setup() {
  git clone -q --depth 1 -b "$TAG" https://github.com/mozilla-firefox/firefox "$SRC"
  /usr/bin/python3 scripts/apply.py "$SRC" "$GITHUB_REPOSITORY"
  cd "$SRC"
  # Use the same Rust as Mozilla does for this version.
  local rust
  rust="$(/usr/bin/python3 "$REPO_DIR/scripts/rust_version.py" taskcluster/kinds/toolchain/rust.yml)"
  rustup toolchain install "$rust" --profile minimal
  rustup default "$rust"
  settings "$FAST"
  keep "MOZCONFIG=$HOME/mozconfig"
  export MOZCONFIG="$HOME/mozconfig"
  if grep -q enable-profile-use "$MOZCONFIG"; then tell "profile=yes"; fi
  ./mach --no-interactive bootstrap --application-choice browser
  if ! ./mach configure; then
    [ "$FAST" = 1 ] || exit 1
    echo "::warning::The optimized settings didn't work. Going on without them."
    settings ""
    ./mach configure
  fi
  df -h /
}

compile() {
  local fast=0 code=0
  if grep -q enable-profile-use "$MOZCONFIG"; then fast=1; fi
  tell "fast=$fast"
  cd "$SRC"
  timeout --signal=INT --kill-after=120 285m ./mach build || code=$?
  "$HOME/.mozbuild/sccache/sccache" --show-stats || true
  "$HOME/.mozbuild/sccache/sccache" --stop-server || true
  if [ "$code" = 0 ]; then
    tell "done=true"
  elif [ "$code" = 124 ] || [ "$code" = 137 ]; then
    echo "Ran out of time. What finished is saved, so the next try starts further along."
  elif [ "$fast" = 1 ]; then
    tell "fast=0"
    echo "::warning::The optimized build failed (code $code). Starting over without the optimizations."
  else
    exit "$code"
  fi
}

# GitHub keeps 10 GB of saved work per repo, for Windows and Linux together.
# Only the newest of each is ever used, so the older ones go.
tidy() {
  local kind id
  for kind in sccache- linux-sccache-; do
    gh cache list -R "$GITHUB_REPOSITORY" --key "$kind" --sort created_at --order desc --limit 50 --json id --jq '.[1:][].id' |
      while read -r id; do gh cache delete "$id" -R "$GITHUB_REPOSITORY" || true; done || true
  done
}

again() {
  if [ "$ATTEMPT" -ge 4 ]; then
    echo "::error::Still not finished after 4 tries."
    exit 1
  fi
  gh workflow run linux.yml -R "$GITHUB_REPOSITORY" --ref "$GITHUB_REF_NAME" -f attempt=$((ATTEMPT + 1)) -f fast="$1"
}

fill() { sed "s/@NAME@/$NAME/g; s/@BIN@/$BIN/g; s#@REPO@#$GITHUB_REPOSITORY#g" "$REPO_DIR/scripts/linux/$1"; }

package() {
  cd "$SRC"
  ./mach package
  mkdir -p "$OUT"
  readelf -d "$OBJ/dist/$BIN/updater" | grep -qF '[$ORIGIN]' || {
    echo "::error::The updater can't find its libraries, so nobody would get updates."
    exit 1
  }
  local tar files="https://github.com/$GITHUB_REPOSITORY/releases/download/$RELEASE"
  tar="$OUT/$BIN-linux.tar.xz"
  cp "$OBJ"/dist/"$BIN"-*.linux-x86_64.tar.xz "$tar"
  MAR="$OBJ/dist/host/bin/mar" MOZ_PRODUCT_VERSION="$VERSION" MAR_CHANNEL_ID="$BIN-release" \
    bash tools/update-packaging/make_full_update.sh "$OUT/$BIN.mar" "$OBJ/dist/$BIN"
  python3 "$REPO_DIR/scripts/make_update_xml.py" "$OUT/$BIN.mar" "$OBJ/dist/$BIN/platform.ini" "$files/$BIN.mar" "$OUT/update.xml" linux
  printf '%s\n%s\n%s\n' "$VERSION" "$files/$BIN-linux.tar.xz" "$(sha512sum "$tar" | cut -d' ' -f1)" > "$OUT/version.txt"
  fill install.sh > "$OUT/install.sh"
  fill install.desktop > "$OUT/install-$BIN.desktop"
  ls -la "$OUT"
}

try() { # install it like a person would, on three kinds of Linux
  cd "$OUT"
  # The same files, but from this folder: nothing is published yet.
  mkdir -p from && cp install.sh from/ && cp "$BIN-linux.tar.xz" from/ && sed "2s#.*#$BIN-linux.tar.xz#" version.txt > from/version.txt
  cp "$REPO_DIR/scripts/linux/check.sh" from/
  chmod -R a+rX . && mkdir -p pics && chmod 777 pics
  local run=(docker run --rm --shm-size=1g -e BIN="$BIN" -e VERSION="$VERSION" -v "$PWD/from:/from:ro" -v "$PWD/pics:/pics")
  "${run[@]}" debian:12 bash /from/check.sh debian
  "${run[@]}" ubuntu:24.04 bash /from/check.sh ubuntu
  "${run[@]}" archlinux:latest bash /from/check.sh arch
}

publish() {
  local page="Copy this into a terminal (Konsole on a Steam Deck, in Desktop Mode):

\`\`\`
curl -fsSL https://github.com/$GITHUB_REPOSITORY/releases/download/linux/install.sh | bash
\`\`\`

Works on Debian, Ubuntu, Mint, Fedora, Arch and SteamOS. No password, and it updates itself. To remove it: \`~/.local/bin/$BIN --uninstall\`

Rather not type? Download **install-$BIN.desktop** below and double-click it. If its name ends in .download, take that part off first."
  cd "$OUT"
  gh release create "$RELEASE" "$BIN-linux.tar.xz" "$BIN.mar" --target "$GITHUB_SHA" --latest=false \
    --title "$NAME $VERSION for Linux" --notes "The files behind the Linux version. To install it, go to [this page](https://github.com/$GITHUB_REPOSITORY/releases/tag/linux)."
  gh release view linux >/dev/null 2>&1 || gh release create linux --target "$GITHUB_SHA" --latest=false --title "$NAME for Linux" --notes "$page"
  gh release edit linux --latest=false --title "$NAME for Linux" --notes "$page"
  # update.xml goes last: that's the one browsers look at.
  gh release upload linux --clobber install.sh "install-$BIN.desktop" version.txt
  gh release upload linux --clobber update.xml
  local n
  for n in $(gh issue list --state open --limit 100 --json number,title --jq '.[] | select(.title == "Linux build failed") | .number'); do
    gh issue close "$n" --comment "Fixed: $NAME $VERSION for Linux is out."
  done
}

warn() {
  bash scripts/alert.sh "Linux build failed" "The Linux build didn't make it ($RESULTS). Linux and Steam Deck keep the version they have, and Windows isn't affected. Log: $GITHUB_SERVER_URL/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID"
}

"$@"
