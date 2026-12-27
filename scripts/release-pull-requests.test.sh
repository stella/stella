#!/usr/bin/env bash
# Exercise the release filters against the unfiltered open-PR listing.
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
subject="$script_dir/release-pull-requests.sh"
stub_dir="$(mktemp -d)"
trap 'rm -rf "$stub_dir"' EXIT

cat > "$stub_dir/gh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
for argument in "$@"; do
  if [[ "$argument" == "--search" || "$argument" == --search=* ]]; then
    echo "release recognition must not use the search index" >&2
    exit 1
  fi
done
[[ "$*" == 'pr list --repo stella/stella --state open --base main --limit 500 --json number,title,isDraft,isCrossRepository,headRefName' ]] || exit 1
printf '%s\n' "$STELLA_TEST_PULL_REQUESTS"
EOF
chmod +x "$stub_dir/gh"

fixtures='[
  {"number":4193,"title":"chore: release v0.9.43","isDraft":false,"isCrossRepository":false},
  {"number":4194,"title":"chore: release v0.9.44","isDraft":true,"isCrossRepository":false},
  {"number":4195,"title":"chore: release v0.9.45","isDraft":false,"isCrossRepository":true},
  {"number":4196,"title":"fix: chore: release v0.9.43","isDraft":false,"isCrossRepository":false},
  {"number":4197,"title":"chore: release notes","isDraft":false,"isCrossRepository":false}
]'

expect_output() {
  local name="$1" listing="$2" expected="$3"
  shift 3
  local actual
  actual="$(STELLA_TEST_PULL_REQUESTS="$listing" PATH="$stub_dir:$PATH" bash "$subject" "$@")"
  if [[ "$actual" != "$expected" ]]; then
    printf 'FAIL %s\nexpected: %s\nactual: %s\n' "$name" "$expected" "$actual" >&2
    exit 1
  fi
  echo "ok   $name"
}

expect_output "no release open" '[]' \
  $'open_other=0\ncurrent_is_release=false\nnumbers=' --repo stella/stella --number 12
expect_output "workflow recognizes the release without a number" "$fixtures" \
  $'open_other=1\ncurrent_is_release=false\nnumbers=4193' --repo stella/stella
expect_output "queue recognizes the current release" "$fixtures" \
  $'open_other=0\ncurrent_is_release=true\nnumbers=4193' --repo stella/stella --number 4193
for number in 12 4194 4195 4196 4197; do
  expect_output "ignores non-release $number" "$fixtures" \
    $'open_other=1\ncurrent_is_release=false\nnumbers=4193' --repo stella/stella --number "$number"
done

limit_fixture=$(jq -cn '[range(500) | {number:.,title:"fix: ordinary",isDraft:false,isCrossRepository:false}]')
if STELLA_TEST_PULL_REQUESTS="$limit_fixture" PATH="$stub_dir:$PATH" bash "$subject" --repo stella/stella >"$stub_dir/output" 2>"$stub_dir/error"; then
  echo "FAIL must refuse a partial listing" >&2
  exit 1
fi
[[ ! -s "$stub_dir/output" ]]
grep -q 'reached the 500 limit' "$stub_dir/error"

if STELLA_TEST_PULL_REQUESTS='[]' PATH="$stub_dir:$PATH" bash "$subject" --repo stella/stella --number abc >/dev/null 2>&1; then
  echo "FAIL rejects a non-numeric --number" >&2
  exit 1
fi
if PATH="$stub_dir:$PATH" bash "$subject" >/dev/null 2>&1; then
  echo "FAIL requires --repo" >&2
  exit 1
fi

overlap='[{"number":12,"headRefName":"changeset-release/main","title":"chore: version packages","isCrossRepository":false},
          {"number":13,"headRefName":"release/v1.0.0","title":"chore: release v1.0.0","isCrossRepository":false}]'
for number in 12 14; do
  if VERSION_QUEUE_CHAIN='[{"pr":12}]' STELLA_TEST_PULL_REQUESTS="$overlap" PATH="$stub_dir:$PATH" bash "$subject" --repo stella/stella --number "$number"; then
    echo "FAIL version publication overlaps a release" >&2
    exit 1
  fi
done
