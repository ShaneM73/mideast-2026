#!/usr/bin/env bash
# Persist the data store to the orphan `data` branch (one commit, force-pushed, so the
# repository does not grow with every snapshot) and assemble the Pages site in _site/.
#   usage: scripts/publish.sh <datastore-dir> <message>
set -euo pipefail
STORE="${1:?datastore dir}"
MSG="${2:-data update}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

# 1. data branch
pushd "$STORE" >/dev/null
rm -rf .git
git init -q -b data
git config user.name "github-actions[bot]"
git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
git add -A
git commit -q -m "$MSG ($(date -u +%Y-%m-%dT%H:%MZ))"
git push -q -f "https://x-access-token:${GITHUB_TOKEN}@github.com/${GITHUB_REPOSITORY}.git" data:data
rm -rf .git
popd >/dev/null

# 2. site = web app + data
rm -rf "$ROOT/_site"
mkdir -p "$ROOT/_site"
cp -r "$ROOT/web/." "$ROOT/_site/"
rm -rf "$ROOT/_site/data"
mkdir -p "$ROOT/_site/data"
cp -r "$STORE/." "$ROOT/_site/data/"
# (no .nojekyll needed: Pages deployed from an Actions artifact skips Jekyll)
du -sh "$ROOT/_site"
