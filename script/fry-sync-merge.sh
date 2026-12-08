#!/usr/bin/env bash
# Merge a pinned upstream commit into a pinned fork commit on a sync branch.
# Used by both jobs of upstream-sync.yml so that the tree that was tested is
# the tree that gets pushed. No credentials are needed or used here.
#   usage: fry-sync-merge.sh <upstream-sha> <branch-suffix> <base-sha>
# Run it from a copy outside the work tree (with fry-keep-identity.mjs next to
# it): the merge must not be able to swap the script that is running.
# Leaves sync/upstream-<date> checked out on a clean merge. Writes
# conflict=true|false and tree=<sha> to $GITHUB_OUTPUT, the conflicting files to
# $RUNNER_TEMP/conflicts.txt and what upstream changed under .github/workflows
# (not applied, see below) to $RUNNER_TEMP/workflow-changes.txt.
#
# The merge commit is the upstream merge plus two deliberate resolutions:
#  - .github/workflows keeps the fork's files. A push made with GITHUB_TOKEN is
#    rejected when it changes workflow files (the token has no "workflows"
#    permission), and the fork's copies of upstream's publish/release/Pages
#    workflows carry the guard that keeps them from running here. Upstream's
#    workflow changes are listed in the PR for a human to apply.
#  - package.json / package-lock.json, only when they conflict with a version
#    on both sides: upstream's content, the fork's name, version, private flag
#    and scripts (fry-keep-identity.mjs).
# Any other conflict aborts the merge and reports conflict=true. So does a
# package file that one side deleted and the other modified (there is no
# upstream content to take), and any failure while resolving the package files.
# Every conflict outcome writes conflict=true|false to $GITHUB_OUTPUT. An early
# failure (fetch, cat-file, merge-base, the final commit) exits non-zero and
# writes nothing: the step fails, the run is red and nothing is pushed.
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

# What upstream changed under .github/workflows since the last common commit.
mb=$(git merge-base "$base" "$usha")
git diff --name-status "$mb" "$usha" -- .github/workflows > "$tmp/workflow-changes.txt"

# Takes upstream's side of the conflicting package files and puts the fork's
# identity back. Returns non-zero (the caller aborts the merge and reports a
# conflict) when a file has no version on one side (modify/delete: upstream
# deleted what the fork changed, or the reverse) or anything else goes wrong.
# Every step is checked by hand: "set -e" is off inside a function that is
# tested by "if !".
resolve_package_files() {
  local f stages
  for f in package.json package-lock.json; do
    grep -qxF "$f" "$tmp/conflicts.txt" || continue
    stages=$(git ls-files -u -- "$f" | awk '{print $3}' | sort -u | tr -d '\n')
    [ "$stages" = 123 ] || [ "$stages" = 23 ] || return 1
    git checkout --theirs -- "$f" || return 1
  done
  node "$here/fry-keep-identity.mjs" "$tmp/fork-package.json" || return 1
  git add package.json package-lock.json || return 1
}

if ! git merge --no-ff --no-commit "$usha"; then
  git diff --name-only --diff-filter=U > "$tmp/conflicts.txt"
  if grep -qvxE 'package(-lock)?\.json|\.github/workflows/.+' "$tmp/conflicts.txt"; then
    git merge --abort
    echo "conflict=true" >> "$out"
    exit 0
  fi
  # Only files that are resolved below remain: take upstream's package files
  # (identity is put back afterwards); workflow files are reset to the fork's.
  if grep -qxE 'package(-lock)?\.json' "$tmp/conflicts.txt"; then
    if ! resolve_package_files; then
      git merge --abort
      echo "conflict=true" >> "$out"
      exit 0
    fi
  fi
fi

git rm -rfq --ignore-unmatch -- .github/workflows
git checkout "$base" -- .github/workflows

git commit -q -m "Merge upstream esphome/esp-web-tools main ($short)"
echo "conflict=false" >> "$out"
echo "tree=$(git rev-parse 'HEAD^{tree}')" >> "$out"
