#!/usr/bin/env bash
set -euo pipefail

retry="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/retry.sh"
export_dir=$(mktemp -d "${RUNNER_TEMP:?}/fresh-web-XXXXXX")
trap 'rm -rf "$export_dir"' EXIT
bun scripts/git-path-list.ts index . > "$export_dir/tracked-index"
git archive HEAD | tar -x -C "$export_dir"
cd "$export_dir"
test ! -e apps/web/src/routeTree.gen.ts
test ! -e apps/web/src/route-templates.gen.ts
test ! -e apps/web/src/generated/api-routes.gen.ts
# Metadata lets manifest tests check ignores, while all sources come from archive.
git init --quiet
git update-index -z --index-info < "$export_dir/tracked-index"
bash "$retry" bun ci --ignore-scripts
cp apps/web/.env.example apps/web/.env
bun run typegen
bun run --cwd apps/web typecheck
test -s apps/web/src/routeTree.gen.ts
test -s apps/web/src/route-templates.gen.ts
rm apps/web/src/routeTree.gen.ts apps/web/src/route-templates.gen.ts
bun run --cwd apps/web test scripts/generate-route-tree.test.ts scripts/network-baseline-route-tree.test.ts src/public-crawl-policy.test.ts
test -s apps/web/src/routeTree.gen.ts
test -s apps/web/src/route-templates.gen.ts
bun test --timeout 35000 scripts/generated-files.test.ts scripts/generated-files-depth.test.ts scripts/code-check-affected.test.ts
bun run --cwd packages/scripts test src/web-generation-cache.test.ts
bun run --cwd apps/web generate:route-tree --check

# The injected nondeterminism test must fail when the byte comparison is removed.
generator=apps/web/scripts/generate-route-tree.ts
cp "$generator" "$export_dir/generator-before-mutation.ts"
python3 - <<'PY_MUTATION'
from pathlib import Path
p = Path("apps/web/scripts/generate-route-tree.ts")
s = p.read_text()
needle = "if (!actual.equals(expected))"
assert s.count(needle) == 1
p.write_text(s.replace(needle, "if (false)"))
PY_MUTATION
status=0
bun run --cwd apps/web test scripts/generate-route-tree.test.ts -t 'rejects injected nondeterminism' > "$export_dir/mutation.log" 2>&1 || status=$?
cp "$export_dir/generator-before-mutation.ts" "$generator"
cat "$export_dir/mutation.log"
test "$status" -ne 0
grep -q 'rejects injected nondeterminism' "$export_dir/mutation.log"
grep -Eq 'promise.*resolv|[1-9][0-9]* fail' "$export_dir/mutation.log"
rm apps/web/src/routeTree.gen.ts apps/web/src/route-templates.gen.ts
bun run --cwd apps/web build
test -s apps/web/src/routeTree.gen.ts
test -s apps/web/src/route-templates.gen.ts
test -s apps/web/dist/runtime.js
printf 'Fresh export: web typecheck, focused tests, build, cache restoration and mutation proof passed.\n' >> "$GITHUB_STEP_SUMMARY"
