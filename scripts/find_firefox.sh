#!/usr/bin/env bash
# Finds the newest Firefox release on our long-term line.
# Prints: tag=... version=... newest_major=...
set -euo pipefail
url=https://github.com/mozilla-firefox/firefox
tags=$(git ls-remote --tags "$url" 'refs/tags/FIREFOX_*esr_RELEASE' | sed -nE 's#.*refs/tags/(FIREFOX_[0-9_]+esr_RELEASE)$#\1#p')
tag=$(grep "^FIREFOX_${ESR_MAJOR}_" <<<"$tags" | sort -V | tail -1)
[ -n "$tag" ] || { echo "No Firefox $ESR_MAJOR ESR release found" >&2; exit 1; }
echo "tag=$tag"
echo "version=$(sed -E 's/FIREFOX_([0-9_]+)esr_RELEASE/\1/; s/_/./g' <<<"$tag")"
echo "newest_major=$(sed -E 's/FIREFOX_([0-9]+)_.*/\1/' <<<"$tags" | sort -n | tail -1)"
