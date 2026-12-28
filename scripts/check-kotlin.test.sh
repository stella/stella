#!/usr/bin/env bash
# Exercise file discovery and the pinned installation without the network.
set -euo pipefail
source_root=$PWD
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT

fail() {
  echo "$1" >&2
  exit 1
}

repo="$root/repo"
mkdir -p "$repo/scripts/ci" "$repo/packages/scripts/src" "$repo/app" "$root/bin"
cp "$source_root/scripts/check-kotlin.sh" "$source_root/scripts/git-path-list.ts" \
  "$source_root/scripts/retry.sh" "$repo/scripts/"
cp "$source_root/packages/scripts/src/git-tracked-paths.ts" "$repo/packages/scripts/src/"
cp "$source_root/scripts/ci/source-tools.sh" "$repo/scripts/ci/"
cd "$repo"
git init -q

export CALLS="$root/calls"
# Every download is this ktlint; java stands in for detekt.
cat >"$root/download" <<'STUB'
#!/usr/bin/env bash
printf 'ktlint %s\n' "$@" >>"$CALLS"
exit "${ktlint_status:-0}"
STUB
cat >"$root/bin/java" <<'STUB'
#!/usr/bin/env bash
if [[ $1 == -version ]]; then exit "${java_status:-0}"; fi
[[ $1 == -jar && -f $2 && $3 == --input && $# == 4 ]] || exit 1
echo "detekt $4" >>"$CALLS"
exit "${detekt_status:-0}"
STUB
cat >"$root/bin/curl" <<'STUB'
#!/usr/bin/env bash
echo curl >>"$CALLS"
while (($# > 1)); do
  if [[ $1 == --output ]]; then
    cp "$DOWNLOAD" "$2"
    exit
  fi
  shift
done
exit 1
STUB
chmod +x "$root/bin/java" "$root/bin/curl"
export DOWNLOAD="$root/download"
export PATH="$root/bin:$PATH"

check() {
  rm -f "$CALLS"
  bash scripts/check-kotlin.sh 2>"$root/errors"
}
refused_before_download() {
  if check; then fail "$1"; fi
  [[ ! -e $CALLS ]] || fail "$1 before a download"
}

refused_before_download 'No tracked Kotlin file must fail the check'

touch -- app/Main.kt app/build.gradle.kts 'app/žluťoučký kůň.kt' --config=x.kt app/untracked.kt app/Main.java
git add -- . ':(exclude)app/untracked.kt'

if check; then fail 'A download with another digest must fail the check'; fi
grep -q 'did NOT match' "$root/errors" || fail 'The digest must be what failed'
if grep -Eq '^(ktlint|detekt)' "$CALLS"; then fail 'An unverified tool must not run'; fi
if DOWNLOAD="$root/missing" RETRY_ATTEMPTS=1 check; then
  fail 'A failed download must fail the check'
fi

# From here the stubs count as the pinned tools, except the one named unverified.
cat >"$root/bin/shasum" <<'STUB'
#!/usr/bin/env bash
! grep -q "/${unverified:-none}.download$"
STUB
chmod +x "$root/bin/shasum"
for tool in ktlint detekt; do
  if unverified=$tool check; then fail "Another digest for $tool alone must fail the check"; fi
  if grep -Eq '^(ktlint|detekt)' "$CALLS"; then fail "No tool may run when $tool is unverified"; fi
done

check
LC_ALL=C sort >"$root/expected" <<'FILES'
./--config=x.kt
./app/Main.kt
./app/build.gradle.kts
./app/žluťoučký kůň.kt
FILES
sed -n 's/^ktlint //p' "$CALLS" | LC_ALL=C sort | diff "$root/expected" -
sed -n 's/^detekt //p' "$CALLS" | tr , '\n' | LC_ALL=C sort | diff "$root/expected" -

# A listing that breaks off names some files; linting only those must not pass.
cat >"$root/bin/bun" <<'STUB'
#!/usr/bin/env bash
printf 'app/Main.kt\0'
exit 1
STUB
chmod +x "$root/bin/bun"
refused_before_download 'A failed file listing must fail the check'
rm "$root/bin/bun"

if ktlint_status=1 check; then fail 'A ktlint failure must fail the check'; fi
grep -q '^detekt' "$CALLS" || fail 'detekt must also run after a ktlint failure'
if detekt_status=2 check; then fail 'A detekt failure must fail the check'; fi

java_status=1 refused_before_download 'A missing Java must fail the check'

for file in 'app/a,b.kt' 'app/a;b.kt'; do
  touch "$file"
  git add -- "$file"
  refused_before_download "A path that detekt would split must fail the check: $file"
  grep -Fq "$file" "$root/errors" || fail "The error must name $file"
  git rm -q --cached -- "$file"
done
