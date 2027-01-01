#!/usr/bin/env bash
# Check the local oxlint rules under `.oxlint-plugins`: lint the rule sources
# and their tests, run the tests, and lint the regression fixtures under
# `.oxlint-plugins/__fixtures__`. Each fixture relies on
# `oxlint-disable-next-line` directives that go unused when the
# associated custom rule regresses, so they go through scripts/lint.ts,
# whose check reports unused directives as errors.
#
# Arguments forwarded by callers (e.g. `--affected` from
# `bun run lint -- --affected` in CI) are intentionally swallowed:
# the fixtures are a fixed, tiny target that does not participate
# in turbo's affected-packages graph.
set -euo pipefail

# CI hands the base over; a local run compares against the canonical `main`,
# because in a fork clone `origin` is the fork.
base_ref="${RATCHET_BASE_REF:-}"
if [[ -z "$base_ref" ]]; then
  script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
  # shellcheck source=scripts/canonical-base.sh
  source "$script_dir/canonical-base.sh"
  if ! base_ref="$(canonical_base_ref)"; then
    echo "This script takes no --base: set RATCHET_BASE_REF=<ref> instead." >&2
    exit 1
  fi
fi

bun scripts/check-swallowed-item-error-ledger.ts --self-test
bun scripts/check-swallowed-item-error-ledger.ts
bun scripts/check-test-state-baseline.ts --kind ambient-time --base "$base_ref"
bun scripts/check-test-state-baseline.ts --kind real-timers --base "$base_ref"
bun scripts/check-rust-test-determinism.ts --base "$base_ref"
bun test --timeout 35000 ./scripts/check-rust-test-determinism.test.ts
bun scripts/check-concurrency-exceptions.ts
bun test --timeout 35000 ./scripts/check-concurrency-exceptions.test.ts
bun scripts/check-contract-domain-ledger.ts --self-test
bun scripts/check-contract-domain-ledger.ts
bun scripts/check-audit-mutation-ledger.ts --base "$base_ref"
bun scripts/calendar-day-ledger.ts --self-test
bun scripts/calendar-day-ledger.ts
bun scripts/fill-diagnostics-ledger.ts --self-test
bun scripts/test-timing-ledger.ts --self-test
bun scripts/test-timing-ledger.ts --base "$base_ref"
bun scripts/refusal-code-ledger.ts --self-test
bun scripts/refusal-code-ledger.ts --base "$base_ref"

bash scripts/check-oxlint-node-loader.test.sh
bash scripts/check-oxlint-node-loader.sh lint/design/oxlint.config.ts
bun scripts/check-oxlint-design-system.ts

# The rule sources sit outside every Turbo workspace, so no workspace `lint`
# reaches them. The fixtures are excluded: they violate rules on purpose and
# are linted on their own below. The file list comes from git for the reason
# `lint-root-scripts.sh` gives: a directory target can silently match nothing.
plugin_sources=()
while IFS= read -r -d '' file; do
  plugin_sources+=("${file}")
done < <(bun scripts/git-path-list.ts tracked . '.oxlint-plugins/*.ts' \
  ':(exclude).oxlint-plugins/__fixtures__/**')

if [[ ${#plugin_sources[@]} -eq 0 ]]; then
  echo "lint-oxlint-fixtures: no rule sources found; refusing to pass vacuously" >&2
  exit 1
fi

bun scripts/lint.ts "${plugin_sources[@]}"

bun test --timeout 35000 ./scripts/oxlint-safe-fixers.test.ts
bun test --timeout 35000 ./scripts/oxlint-additional-guards.test.ts
bun test --timeout 35000 ./scripts/check-oxlint-plugin-registry.test.ts
bun test --timeout 35000 ./scripts/check-oxlint-fixture-counts.test.ts
# One isolated worker per core: the rule test files share no state, and run
# serially they dominate this check.
bun scripts/run-custom-lint-tests.ts --parallel
bun scripts/check-desktop-section-sign-glyph.ts

# Directive usage proves each expected hit fires at least once; the count
# check then proves each fires exactly as often as its fixture line claims.
bun scripts/check-oxlint-fixture-counts.ts

exec bun scripts/lint.ts --no-type-check .oxlint-plugins/__fixtures__
