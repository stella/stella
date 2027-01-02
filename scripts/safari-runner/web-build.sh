#!/usr/bin/env bash
# Checks the fetched web build against the target and gives it the addresses
# of the HTTPS proxy. Every other byte stays as CI built it.
set -euo pipefail

. scripts/safari-runner/target.env
archive=$1
build=apps/web/dist

digest=$(shasum -a 256 "$archive" | cut -d ' ' -f 1)
if [[ "$digest" != "$WEB_DIGEST" ]]; then
  echo "::error::the web build is $digest, expected $WEB_DIGEST"
  exit 1
fi
echo "web build $WEB_ARTIFACT, digest as GitHub gives it: $digest"

mkdir -p "$build"
unzip -q "$archive" -d "$build"
echo "built from $(jq -r .commit "$build/client/version.json")"

grep -rlaE 'http://localhost:(3000|3001|9000)' "$build" | while IFS= read -r file; do
  LC_ALL=C sed -i '' \
    -e 's#http://localhost:3000#https://localhost:3443#g' \
    -e 's#http://localhost:3001#https://localhost:3444#g' \
    -e 's#http://localhost:9000#https://127.0.0.1:3444#g' "$file"
done
