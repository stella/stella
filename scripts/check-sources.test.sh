#!/usr/bin/env bash
# Exercise the file selection without downloading tools or compiling native code.
set -euo pipefail
runner=$PWD/scripts/ci/check-sources.sh
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
cd "$root"
git init -q
mkdir -p scripts/fixtures bin apps/api/drizzle/example
ln -s "$(command -v bun)" bin/real-bun
for name in shellcheck shfmt swiftlint swiftformat bun; do
  cat >"bin/$name" <<'STUB'
#!/usr/bin/env bash
if [[ ${0##*/} == bun && $1 == */tracked-sources.ts ]]; then
  exec bin/real-bun "$@"
fi
echo "${0##*/} $*" >> calls
[[ ! -e fail-"${0##*/}" ]]
STUB
  chmod +x "bin/$name"
done
echo 'echo hadolint >>calls' >scripts/check-hadolint.sh
echo 'echo kotlin >>calls; [[ ! -e fail-kotlin ]]' >scripts/check-kotlin.sh
export PATH="$root/bin:$PATH"
touch old.sql old.swift scripts/fixtures/test.sql
git add old.sql old.swift scripts/fixtures/test.sql
base=$(git write-tree)
git mv old.swift 'new name.swift'
echo changed >scripts/fixtures/test.sql
touch 'new file.sh' standalone.sql apps/api/drizzle/example/migration.sql
git add 'new file.sh' standalone.sql apps/api/drizzle/example/migration.sql
bash "$runner" "$base"
for tool in shellcheck shfmt swiftlint swiftformat bun; do
  grep -q "^$tool " calls
done
if grep -Eq '^(hadolint|kotlin)' calls; then
  echo 'Dockerfiles and Kotlin files must be checked only when one or its lint changes' >&2
  exit 1
fi
grep -Fq './new name.swift' calls
grep -Fq './new file.sh' calls
grep -Fq 'bun --bun squawk check ./apps/api/drizzle/example/migration.sql' calls
grep -Fq 'bun --bun squawk format --check ./standalone.sql' calls
if grep -Eq '^bun --bun squawk format .*migration.sql' calls; then exit 1; fi
if grep -Eq 'old.sql|test.sql' calls; then
  exit 1
fi
mkdir -p docker/audit scripts/ci packages/scripts/src
for file in docker/audit/Dockerfile docker/sandbox.Dockerfile docker/api.Dockerfile.prod Dockerfile.dev .hadolint.yaml \
  scripts/check-hadolint.sh scripts/ci/check-sources.sh scripts/ci/source-tools.sh \
  scripts/git-path-list.ts packages/scripts/src/git-tracked-paths.ts; do
  touch "$file"
  before=$(git write-tree)
  git add "$file"
  rm calls
  bash "$runner" "$before"
  grep -q '^hadolint$' calls || {
    echo "A change to $file must check the Dockerfiles" >&2
    exit 1
  }
done
for file in docker/audit/Dockerfile .hadolint.yaml scripts/ci/source-tools.sh; do
  before=$(git write-tree)
  git rm -q --cached "$file"
  rm "$file" calls
  bash "$runner" "$before"
  grep -q '^hadolint$' calls || {
    echo "Deleting $file must check the Dockerfiles" >&2
    exit 1
  }
done
mkdir -p app
for file in 'app/žluťoučký kůň.kt' app/build.gradle.kts .editorconfig app/.editorconfig scripts/check-kotlin.sh \
  scripts/ci/check-sources.sh scripts/ci/source-tools.sh \
  scripts/git-path-list.ts packages/scripts/src/git-tracked-paths.ts; do
  echo '# changed' >>"$file"
  before=$(git write-tree)
  git add "$file"
  rm calls
  bash "$runner" "$before"
  grep -q '^kotlin$' calls || {
    echo "A change to $file must check the Kotlin files" >&2
    exit 1
  }
done
touch fail-kotlin
if bash "$runner" "$before"; then
  echo 'A Kotlin lint failure must fail the check' >&2
  exit 1
fi
rm fail-kotlin
for file in app/build.gradle.kts app/.editorconfig scripts/ci/source-tools.sh; do
  before=$(git write-tree)
  git rm -q --cached "$file"
  rm "$file" calls
  bash "$runner" "$before"
  grep -q '^kotlin$' calls || {
    echo "Deleting $file must check the Kotlin files" >&2
    exit 1
  }
done
touch fail-swiftlint
if bash "$runner" "$base"; then
  echo 'A lint failure must fail the check' >&2
  exit 1
fi
rm fail-swiftlint
rm calls
bash "$runner" --all
grep -q '^hadolint$' calls
grep -q '^kotlin$' calls
grep -Fq './old.sql' calls
