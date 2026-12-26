#!/usr/bin/env bash
# Exercise the file selection without downloading tools or compiling native code.
set -euo pipefail
runner=$PWD/scripts/ci/check-sources.sh
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
cd "$root"
git init -q
mkdir -p scripts/fixtures bin
for name in shellcheck shfmt swiftlint swiftformat sqlfluff; do
  cat >"bin/$name" <<'STUB'
#!/usr/bin/env bash
echo "${0##*/} $*" >> calls
[[ ${FAIL_TOOL:-} != "${0##*/}" ]]
STUB
  chmod +x "bin/$name"
done
export PATH="$root/bin:$PATH"
touch old.sql old.swift scripts/fixtures/test.sql
git add old.sql old.swift scripts/fixtures/test.sql
base=$(git write-tree)
git mv old.swift 'new name.swift'
echo changed >scripts/fixtures/test.sql
touch 'new file.sh' migration.sql
git add 'new file.sh' migration.sql
bash "$runner" "$base"
for tool in shellcheck shfmt swiftlint swiftformat sqlfluff; do
  grep -q "^$tool " calls
done
grep -Fq './new name.swift' calls
grep -Fq './new file.sh' calls
grep -Fq './migration.sql' calls
if grep -Eq 'old.sql|test.sql' calls; then
  exit 1
fi
if FAIL_TOOL=swiftlint bash "$runner" "$base"; then
  echo 'A lint failure must fail the check' >&2
  exit 1
fi
