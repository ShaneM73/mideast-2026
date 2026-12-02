#!/usr/bin/env bash
# Clone the current `data` branch into <dir> (empty dir if the branch does not exist yet).
set -euo pipefail
DIR="${1:?target dir}"
rm -rf "$DIR"
if git ls-remote --exit-code --heads "https://github.com/${GITHUB_REPOSITORY}.git" data >/dev/null 2>&1 || \
   git ls-remote --exit-code --heads "https://x-access-token:${GITHUB_TOKEN}@github.com/${GITHUB_REPOSITORY}.git" data >/dev/null 2>&1; then
  git clone -q --depth 1 --branch data "https://x-access-token:${GITHUB_TOKEN}@github.com/${GITHUB_REPOSITORY}.git" "$DIR"
  rm -rf "$DIR/.git"
else
  mkdir -p "$DIR"
fi
mkdir -p "$DIR/live" "$DIR/analyses"
