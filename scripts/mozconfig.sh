#!/usr/bin/env bash
# Prints the Firefox build settings. Uses SHORT and BIN from config.env.
set -euo pipefail
cat <<EOF
ac_add_options --enable-application=browser
ac_add_options --target=x86_64-pc-windows-msvc
ac_add_options --enable-bootstrap
ac_add_options --with-app-name=$BIN
ac_add_options --with-app-basename=$SHORT
ac_add_options --with-branding=browser/branding/$BIN
ac_add_options --enable-update-channel=esr
mk_add_options MOZ_OBJDIR=$OBJ

# Release build. No link-time or profile optimization: they don't fit in
# the time and memory of GitHub's free machines.
ac_add_options --enable-release
ac_add_options --enable-optimize
ac_add_options --disable-debug
ac_add_options --disable-debug-symbols
ac_add_options --disable-tests
ac_add_options --disable-crashreporter
ac_add_options --disable-default-browser-agent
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
ac_add_options --disable-maintenance-service
export MAR_CHANNEL_ID=$BIN-release
export ACCEPTED_MAR_CHANNEL_IDS=$BIN-release
EOF
if [ -n "${SAFEBROWSING_KEY:-}" ]; then
  printf '%s' "$SAFEBROWSING_KEY" > "$HOME/safebrowsing.key"
  echo "ac_add_options --with-google-safebrowsing-api-keyfile=$HOME/safebrowsing.key"
fi
