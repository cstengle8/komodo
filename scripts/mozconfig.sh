#!/usr/bin/env bash
# Prints the Firefox build settings. Uses SHORT and BIN from config.env.
# FAST=1 adds the optimizations Mozilla uses for its own releases.
# TARGET is windows (or nothing) or linux.
set -euo pipefail
if [ "${TARGET:-windows}" = linux ]; then
  triple=x86_64-pc-linux-gnu
  recording=linux64-profile
else
  triple=x86_64-pc-windows-msvc
  recording=win64-profile
fi
cat <<EOF
ac_add_options --enable-application=browser
ac_add_options --target=$triple
ac_add_options --enable-bootstrap
ac_add_options --with-app-name=$BIN
ac_add_options --with-app-basename=$SHORT
ac_add_options --with-branding=browser/branding/$BIN
ac_add_options --enable-update-channel=esr
mk_add_options MOZ_OBJDIR=$OBJ

# Release build. The big optimizations are at the end, when FAST=1.
ac_add_options --enable-release
ac_add_options --enable-optimize
ac_add_options --disable-debug
ac_add_options --disable-debug-symbols
ac_add_options --disable-tests
ac_add_options --disable-crashreporter
ac_add_options --with-ccache=sccache
export MOZILLA_OFFICIAL=1
export MOZ_SOURCE_REPO=https://github.com/mozilla-firefox/firefox
export MOZ_SOURCE_CHANGESET=$(git rev-parse HEAD)
# One time stamp for the whole build. Without this, packaging stamps the update
# later than the program, and browsers keep "updating" to the version they have.
mk_add_options "export MOZ_BUILD_DATE=$(date -u +%Y%m%d%H%M%S)"
# Only extensions signed by Mozilla can be installed, same as real Firefox.
export MOZ_REQUIRE_SIGNING=1

# Updates: downloaded over HTTPS from this repo and checked against the
# SHA-512 in update.xml. They aren't signed with Mozilla's key, so the
# Windows service that would install them with admin rights is left out.
ac_add_options --enable-unverified-updates
export MAR_CHANNEL_ID=$BIN-release
export ACCEPTED_MAR_CHANNEL_IDS=$BIN-release
EOF
if [ "${TARGET:-windows}" = linux ]; then
  # The name desktops use to match a window with its entry in the app menu.
  echo "export MOZ_APP_REMOTINGNAME=$BIN"
  # Both kinds of Linux desktop: the older X11 and the newer Wayland.
  echo "ac_add_options --enable-default-toolkit=cairo-gtk3-x11-wayland"
else
  echo "ac_add_options --disable-default-browser-agent"
  echo "ac_add_options --disable-maintenance-service"
fi
if [ -n "${SAFEBROWSING_KEY:-}" ]; then
  printf '%s' "$SAFEBROWSING_KEY" > "$HOME/safebrowsing.key"
  echo "ac_add_options --with-google-safebrowsing-api-keyfile=$HOME/safebrowsing.key"
fi

# Mozilla records which parts of Firefox are busy while it browses real pages,
# and compiles those for speed (profile-guided, and across files at link time).
# The recording is public, so we use the same one. It's kept with the finished
# work from earlier builds: a new one would mean compiling everything again.
if [ "${FAST:-}" = 1 ]; then
  major=${VERSION%%.*}
  dir="${SCCACHE_DIR:-$HOME/sccache}/komodo-profile"
  mkdir -p "$dir"
  data="$dir/$VERSION.profdata"
  if [ ! -s "$data" ]; then
    url="https://firefox-ci-tc.services.mozilla.com/api/index/v1/task/gecko.v2.mozilla-esr$major.latest.firefox.$recording/artifacts/public/build/profdata.tar.xz"
    tmp=$(mktemp -d)
    if curl -fsSL --retry 4 --max-time 600 -o "$tmp/p.tar.xz" "$url" && tar -xJf "$tmp/p.tar.xz" -C "$tmp" merged.profdata; then
      rm -f "$dir"/*.profdata
      mv "$tmp/merged.profdata" "$data"
    else
      echo "::warning::Couldn't get Mozilla's profile, so this build is the slower kind." >&2
    fi
  fi
  if [ -s "$data" ]; then
    touch "$data"
    echo "Optimized build, with the profile from $data" >&2
    cat <<EOF
ac_add_options --enable-profile-use=cross
ac_add_options --with-pgo-profile-path=$data
ac_add_options --enable-lto=cross,thin
EOF
  fi
fi
