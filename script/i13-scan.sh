#!/bin/sh
# Fails when anything that looks like a secret is present in the given paths.
# Patterns are written so that this file does not match itself.
set -u
[ "$#" -gt 0 ] || set -- src test dist .github/workflows script
hits=$(grep -rEIn \
  -e '-----BEGIN [A-Z ]*PRIVATE KEY-----' \
  -e 'ghp_[A-Za-z0-9]{20,}' \
  -e 'github_pat_[A-Za-z0-9_]{20,}' \
  -e 'AKIA[0-9A-Z]{16}' \
  -e 'xox[abp]-[A-Za-z0-9-]{10,}' \
  "$@" 2>/dev/null)
if [ -n "$hits" ]; then
  echo "I13: secret-like content found:"
  echo "$hits" | cut -c1-120
  exit 1
fi
echo "I13: no secret patterns in: $*"
