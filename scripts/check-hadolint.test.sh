#!/usr/bin/env bash
# Exercise file discovery and the pinned installation without the network.
set -euo pipefail
source_root=$PWD
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
unset CI HADOLINT_BIN

fail() {
  echo "$1" >&2
  exit 1
}

repo="$root/repo"
mkdir -p "$repo/scripts/ci" "$repo/packages/scripts/src" "$repo/docker" "$root/bin"
cp "$source_root/scripts/check-hadolint.sh" "$source_root/scripts/git-path-list.ts" \
  "$source_root/scripts/retry.sh" "$repo/scripts/"
cp "$source_root/packages/scripts/src/git-tracked-paths.ts" "$repo/packages/scripts/src/"
cp "$source_root/scripts/ci/source-tools.sh" "$repo/scripts/ci/"
cd "$repo"
git init -q

cat >"$root/hadolint" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$@" >"$HADOLINT_CALLS"
exit "${stub_status:-0}"
STUB
chmod +x "$root/hadolint"
export HADOLINT_CALLS="$root/calls"

if HADOLINT_BIN="$root/hadolint" bash scripts/check-hadolint.sh; then
  fail 'No tracked Dockerfile must fail the check'
fi

touch -- Dockerfile Dockerfile.dev Dockerfile.dockerignore .dockerignore untracked.Dockerfile \
  docker/Dockerfile docker/Dockerfile.prod docker/api.Dockerfile.prod docker/Dockerfile.dockerignore \
  'docker/žluťoučký kůň.Dockerfile' '--config=x.Dockerfile'
git add -- . ':(exclude)untracked.Dockerfile'
HADOLINT_BIN="$root/hadolint" bash scripts/check-hadolint.sh
LC_ALL=C sort >"$root/expected" <<'FILES'
--failure-threshold
warning
./--config=x.Dockerfile
./Dockerfile
./Dockerfile.dev
./docker/Dockerfile
./docker/Dockerfile.prod
./docker/api.Dockerfile.prod
./docker/žluťoučký kůň.Dockerfile
FILES
LC_ALL=C sort "$HADOLINT_CALLS" | diff "$root/expected" -

if stub_status=1 HADOLINT_BIN="$root/hadolint" bash scripts/check-hadolint.sh; then
  fail 'A lint failure must fail the check'
fi

rm "$HADOLINT_CALLS"
# A listing that breaks off names some files; linting only those must not pass.
cat >"$root/bin/bun" <<'STUB'
#!/usr/bin/env bash
printf 'Dockerfile\0'
exit 1
STUB
chmod +x "$root/bin/bun"
if PATH="$root/bin:$PATH" HADOLINT_BIN="$root/hadolint" bash scripts/check-hadolint.sh; then
  fail 'A failed file listing must fail the check'
fi
[[ ! -e $HADOLINT_CALLS ]] || fail 'A partial file listing must not be linted'
rm "$root/bin/bun"
for unusable in "$root/missing" "$root" "$repo/Dockerfile"; do
  if HADOLINT_BIN="$unusable" bash scripts/check-hadolint.sh; then
    fail "An unusable HADOLINT_BIN must fail the check: $unusable"
  fi
done
if CI=true HADOLINT_BIN="$root/hadolint" bash scripts/check-hadolint.sh; then
  fail 'CI must not accept HADOLINT_BIN'
fi

# The download is an executable that passes the lint, so only its digest
# stands between it and a green check.
cat >"$root/bin/curl" <<'STUB'
#!/usr/bin/env bash
while (($# > 1)); do
  if [[ $1 == --output ]]; then
    cp "$HADOLINT_DOWNLOAD" "$2"
    exit
  fi
  shift
done
exit 1
STUB
chmod +x "$root/bin/curl"
export HADOLINT_DOWNLOAD="$root/hadolint"
if PATH="$root/bin:$PATH" bash scripts/check-hadolint.sh 2>"$root/errors"; then
  fail 'A download with another digest must fail the check'
fi
grep -q 'did NOT match' "$root/errors" || fail 'The digest must be what failed'
if PATH="$root/bin:$PATH" HADOLINT_DOWNLOAD="$root/missing" RETRY_ATTEMPTS=1 \
  bash scripts/check-hadolint.sh; then
  fail 'A failed download must fail the check'
fi
[[ ! -e $HADOLINT_CALLS ]] || fail 'An unverified or refused tool must not run'
