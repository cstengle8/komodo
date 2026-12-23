#!/usr/bin/env bash
# alert.sh "Title" "Text": opens an issue assigned to the repo owner, which
# GitHub emails to them. If that issue is already open, adds a comment instead.
set -euo pipefail
owner=${GITHUB_REPOSITORY%%/*}
text="@$owner $2"
n=$(gh issue list --state open --limit 100 --json number,title | jq -r --arg t "$1" 'map(select(.title == $t))[0].number // empty')
if [ -n "$n" ]; then
  gh issue comment "$n" --body "$text"
else
  gh issue create --title "$1" --body "$text" --assignee "$owner" || gh issue create --title "$1" --body "$text"
fi
