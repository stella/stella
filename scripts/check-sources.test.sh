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
grep -Fq './new name.swift' calls
grep -Fq './new file.sh' calls
grep -Fq 'bun --bun squawk check ./apps/api/drizzle/example/migration.sql' calls
grep -Fq 'bun --bun squawk format --check ./standalone.sql' calls
if grep -Eq '^bun --bun squawk format .*migration.sql' calls; then exit 1; fi
if grep -Eq 'old.sql|test.sql' calls; then
  exit 1
fi
touch fail-swiftlint
if bash "$runner" "$base"; then
  echo 'A lint failure must fail the check' >&2
  exit 1
fi
rm fail-swiftlint
bash "$runner" --all
grep -Fq './old.sql' calls
