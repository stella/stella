#!/usr/bin/env bash
# Continue only the checks downstream of the signed pair, or retire their
# receipt. Neither operation rebuilds, retags or removes a release asset.
set -euo pipefail

if [[ $# != 2 || ! "$1" =~ ^(continue|drop)$ || ! "$2" =~ ^[1-9][0-9]*$ ]]; then
  echo "usage: bash scripts/desktop-starts/recover.sh continue|drop RUN_ID" >&2
  exit 2
fi
root="repos/stella/stella/actions"
run="$root/runs/$2"
retry="$(dirname "$0")/../gh-retry.sh"
bash "$retry" api "$run" | jq -e '
  .path == ".github/workflows/release-desktop.yml" and .status == "completed"
  and (.conclusion == "failure" or .conclusion == "cancelled")
' >/dev/null
# A partial publication belongs to the existing release recovery procedure.
anchor=$(bash "$retry" api "$run/jobs?per_page=100" | jq -er '
  select(.total_count == (.jobs | length))
  | select([.jobs[] | select(.name == "manifest") | .conclusion] == ["skipped"])
  | [.jobs[] | select(.name == "Check desktop inputs") | .id]
  | select(length == 1) | .[0] | numbers')
receipt=$(bash "$retry" api "$run/artifacts?per_page=100" | jq -er --arg name "desktop-starts-$2" '
  [.artifacts[] | select(.name == $name and .expired == false) | .id]
  | select(length == 1) | .[0] | numbers')

case "$1" in
  continue) bash "$retry" api --method POST "$root/jobs/$anchor/rerun" ;;
  drop) bash "$retry" api --method DELETE "$root/artifacts/$receipt" ;;
esac
