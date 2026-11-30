#!/usr/bin/env bash
# Merge a pinned upstream commit into a pinned fork commit on a sync branch.
# Used by both jobs of upstream-sync.yml so that the tree that was tested is
# the tree that gets pushed. No credentials are needed or used here.
#   usage: fry-sync-merge.sh <upstream-sha> <branch-suffix> <base-sha>
# Run it from a copy outside the work tree (with fry-keep-identity.mjs next to
# it): the merge must not be able to swap the script that is running.
# Leaves sync/upstream-<date> checked out on a clean merge. Writes
# conflict=true|false and tree=<sha> to $GITHUB_OUTPUT and the conflicting
# files to $RUNNER_TEMP/conflicts.txt.
set -euo pipefail
usha=$1
date=$2
base=$3
out=${GITHUB_OUTPUT:-/dev/null}
here=$(cd "$(dirname "$0")" && pwd)
tmp=${RUNNER_TEMP:-/tmp}
short=$(printf '%s' "$usha" | cut -c1-7)

git config user.name "github-actions[bot]"
git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
git remote get-url upstream >/dev/null 2>&1 || git remote add upstream https://github.com/esphome/esp-web-tools.git
git fetch upstream main
git cat-file -e "$usha^{commit}"

git show "$base:package.json" > "$tmp/fork-package.json"
git checkout -B "sync/upstream-$date" "$base"
if git merge --no-ff --no-edit -m "Merge upstream esphome/esp-web-tools main ($short)" "$usha"; then
  echo "conflict=false" >> "$out"
else
  git diff --name-only --diff-filter=U > "$tmp/conflicts.txt"
  # package.json / package-lock.json only clash on name+version: keep the
  # fork identity and take everything else from upstream.
  if ! grep -qvxE 'package(-lock)?\.json' "$tmp/conflicts.txt"; then
    git checkout --theirs package.json package-lock.json
    node "$here/fry-keep-identity.mjs" "$tmp/fork-package.json"
    git add package.json package-lock.json
    git commit --no-edit
    echo "conflict=false" >> "$out"
  else
    git merge --abort
    echo "conflict=true" >> "$out"
    exit 0
  fi
fi
echo "tree=$(git rev-parse 'HEAD^{tree}')" >> "$out"
