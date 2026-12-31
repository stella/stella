## Product Vocabulary

- "matter" is the user- and agent-facing name of the client-engagement
  container: CLI flags, MCP tool inputs, capability ids, help text, and product
  copy. "workspace" is the internal identifier for the same thing (DB schema,
  TypeScript, HTTP routes) and the product-category word ("an open-source legal
  workspace"). Where the two meet, rename at the boundary, once.
  [test: apps/api/src/mcp/input-vocabulary.test.ts]

## Convention Routing

Before changing a convention-governed domain, read and apply the matching
`.agents/skills/conventions-*/SKILL.md`. This includes AI, databases, i18n and
user-facing strings, ingestion, MCP tools and CLI capabilities (agent-facing
schemas, errors, and reference resources), performance measurement for routes,
screens, endpoints, MCP tools, mutations, live events, background jobs and polling
loops, architecture and scale, auth and data access, files and external APIs,
tests, `apps/web` React effects, and user-facing UI. The skills own the detailed
rules.

## Implementation Quality

For a core workflow, name the user-visible outcome and the owner of its
lifecycle before changing it. Apply the **Core workflows** section of
`conventions-testing` during design and review, including when a change
touches only one entry point. A successful request or optimistic UI update
alone cannot establish persistence. Run `bun scripts/workflow-inventory.ts
--report --details` to locate existing journeys and gaps. Name the independent
readback, refusal and recovery, and the broken behavior that made the test
fail. Distinguish an observed pass from a registered test or a smoke check.
New public writes, newly destructive writes and edits to destructive handlers
require executable workflow coverage. Preserve enrolled Postgres scenarios.
[check: bun scripts/workflow-evidence.ts]

Every new guard or lint ships with an autofix or codemod registered in the PR
Autofix job, or enforces only lines changed against the merge base for its first
week. Register the dated scope in `scripts/guard-rollouts/<id>.json` so the existing
dated-waiver inventory and healing checks enforce its seven-day deadline.

- Dead-export checks (knip) enforce the no-placeholder rule where a package is
  enrolled; enroll new packages. [check: check:knip-exports]
- Search before you write. Before adding a helper, module, schema, or validation
  step, check `docs/module-ownership.md` and `packages/*` for the capability.
  Extend the owner; if a second implementation is right, say why in the PR.
  [review]

## Workspace Layout

`apps/*` holds runnable applications and `packages/*` shared or publishable
code. Commands use scoped workspace filters, for example
`bun --filter @stll/web dev`.

- Create a package with `bun run new-package <name> --description "…"`; copying a
  helper between apps is not an option when a package can own it.
  [check: ratchet:cross-app-lib-path-copies]

## Finding Things

- Stored data: `rg <word> apps/api/src/db/schema-index`, generated from the
  schema with one line per column (`file:line` and comment included).
- Owners: `bun scripts/ownership.ts --print` lists the module that owns each
  capability; extend it rather than adding a second one.
- Custom lint rules: the catalogue in `.oxlint-plugins/README.md`, one line per
  rule. Read the rules for the area before writing code in it.

## Commands

`bun run dev` | `dev:web` (3000) | `dev:api` (3001) |
`build` | `lint` | `format` | `typecheck` | `test`

`bun run typecheck` uses Bun’s native checker through the workspace
tasks. Direct project checks use
`bun check -i --no-pretty --all --project=<tsconfig path>`; add `--build` for
solution configs with project references. Manual checks dispatch offers
`typecheck-probe` to verify seeded-error rejection; it runs only on explicit
dispatch. Every PR retains Bun checks.
Editors keep the TypeScript language service because Bun provides no LSP.
Compiler-API tools use `tsrs`, and `apps/landing` keeps `typescript`
(`catalog:ts6`) because `astro check` needs it. For ESM libraries with explicit entry points, use
`bun build --packages=external --dts` and check published exports. Use
`Bun.build()` for custom layouts and worker assets.

To see a change working, `bun run agent:up` starts this checkout's own
seeded, signed-in stack; `agent:cli` and `agent:drive` exercise it and
write evidence, and `agent:attach` is this repository's attach command for
pull request screenshots. See the `dev` skill.

Database deployments use committed migrations via
`bun --filter @stll/api db:migrate`; `db:push` is local schema sync only.

CI autofix formats changed files outside `.github/workflows/`, applies safe
lint fixes, and regenerates selected outputs on same-repository pull requests.
There, local formatting and generator runs are optional, except that workflow
files must be formatted locally. Fork pull requests get no autofix: run
`bun run autofix` (the same generators, lint fixes and formatting, against the
canonical repository's main) before pushing.

Network fetches in CI go through `scripts/retry.sh` (`scripts/gh-retry.sh` for
the GitHub API) or a cache-first action, in a step with its own
`timeout-minutes`; `scripts/check-ci-network-steps.ts` enforces both.

Before `git push`, run `bun run verify --fast` (or `bun run verify:fast`) for a
diff-aware local preflight of about 20 s for a small change: it runs `--type-aware
--type-check` lint on changed TypeScript files plus the path-scoped guards
touched by your diff (`dedupe`, `parser-versions`, `generated-files`, `ratchet`,
`test-peak-rss` memory batches, i18n sync of changed catalogs, the lint backlog,
transfer timeouts, the UI usage ledger, Result consumption outside the web leg,
and the format of shell files if CI's `shfmt` release is installed). A shortened
or missing check names what only CI sees. A change to an
MCP tool, a handler or an `api-contract` schema also runs
`check:mcp-surface-compat`, which reads the last release and takes longer. It checks no
generated file against a fresh run: its last line names the affected ones, which
`bun run verify` checks together with the migrations.

`bun run verify` runs the full local package checks from `ci-checks` in
`.github/workflows/ci.yml`; use it before pushing broader code changes instead
of hand-picking individual checks. For changes confined to documentation or skill
instructions, run the owning generators and validators plus formatting checks
instead. `--all` checks every package instead of only those affected vs
`origin/main`.

For the actual PR and merge-group checks, see the planner in
`.github/workflows/ci.yml`. Preview browser selection with
`bun scripts/e2e-spec-shards.ts select <changed paths...>`.

For fast local pre-push loops on narrow edits, `bun run check:pr-guards` runs
the path-scoped policy, snapshot, and rollout guards, and
`bun run typecheck:changed` runs file-scoped typechecking on modified TypeScript
files.

The scoped test run is filtered by `scripts/test-scope.ts`, not `--affected`: a
suite that reads files outside its own package declares them as
`$TURBO_ROOT$` inputs of its `<name>#test` task in `turbo.json`, and those
declarations both select the package and enter its cache key.
`bun run check:test-input-coverage` fails on an undeclared cross-package read
and on a declared input no test reads any more.

## Merging

Main has a merge queue: GitHub builds main plus the pull request, runs CI on that
commit, and merges only if it passes. Add ready pull requests directly to the
merge queue. `ci-result` remains the required aggregate check.

## Documentation Access

The `stella-docs` MCP server provides on-demand access to library documentation via
`llms.txt`. When implementing features, call `search_docs` for the relevant topic,
then pass a selected URL to `fetch_doc_chunks`. Use `list_doc_sources` to select or
narrow libraries; reserve `fetch_docs` for a small, known Markdown or plain-text
index or page.

**Not covered (no `llms.txt`):** Tailwind CSS. For it, use `WebFetch` or
`WebSearch` directly.

**Setup:** run `bun run setup:mcp` once after cloning.

## Convention & Type-Cost Guards

Convention and suppression ratchets tighten by default. Every lint suppression names
a rule and reason; security-tier suppressions also need a waiver. Type-cost baseline
increases require PR justification and are never a mechanical way to pass CI.

`bun scripts/ratchet.ts --check` measures the merge-base tree and the current
tree using the same metric registry. An increase requires a justified JSON
allowance added in the same PR, at the path the check prints, whose delta
matches the metric (or per-file) increase exactly. Allowances already in the base are inert
and may be pruned. New metrics measure both trees; report-only metrics take no
allowances.

## Property Failure Discipline

A failing property seed is a real bug: fix it, then pin it with a neutral note
in `packages/property-testing/property-seeds.json` after the fix merges.
Extend the generator or oracle to cover the input class. Never rerun until green.
Use `assertProperty` with an explicit stable id for new properties. Keep PR and
merge-queue seeds deterministic; run exploratory fuzzing in the private nightly
tier. A documented contract wins over a suggested oracle; adapt the oracle.
