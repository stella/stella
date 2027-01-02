# Releases

Stella releases are portable application artifacts. The public repository
publishes what any deploy system needs to run Stella, without tying releases to
Stella-specific deploy details.

## Public Release Contract

<!-- BEGIN GENERATED RELEASE ARTIFACT CONTRACT -->

Each release candidate builds three container artifacts once:

- The API image is portable and is the image used by the self-host
  Compose contract.
- The staging Web image and production Web image use their respective
  hosted public URLs; self-hosted operators must build the web image with
  their own public URLs.
- `release-manifest.json` records `image`, `webImage` and
  `productionWebImage` with digest-qualified references.
- The final release aliases these proven digests without rebuilding images.

<!-- END GENERATED RELEASE ARTIFACT CONTRACT -->

Each release tag (`vX.Y.Z` or `vX.Y.Z-rc.N`) also publishes:

- image references by release tag, git SHA, and immutable digest,
- GitHub release notes generated from merged changes, optionally prefixed with
  a manual description from `docs/changelog/<tag>.md`,
- a public changelog entry on `https://stll.app/changelog`, sourced from GitHub
  Releases.

The manifest is intentionally infra neutral. It names artifacts and migrations
only; environment-specific deploy details belong in the operator's private
infrastructure repository.

## Migration Policy

Production deploys should use explicit migration files from
`apps/api/drizzle/`. Do not use `drizzle-kit push` against production.

Schema changes should follow an expand/contract sequence:

1. Add backward-compatible schema first.
2. Deploy app code that can read/write both old and new shapes.
3. Backfill data in a separate, observable job when needed.
4. Remove obsolete schema only after every supported running version no longer
   depends on it.

Application rollback must not require database rollback. Destructive migrations
should lag the release that stopped using the old data.

### Migration completion and deployment failure

Run the release's migration entrypoint to completion before replacing serving
application instances. A migration error exits nonzero and stops promotion;
the existing application version keeps serving. Deferred online work keeps
migration running: it logs `migrate.online_deferred`, waits, and retries until
settled. A deferral does not authorize an application rollout.

Schema lock contention gets bounded retries. Exhausted attempts, a spent retry
budget, or changed migration receipts stop migration with an error. Earlier
committed steps may remain applied; a rerun reads the migration ledger again.
Inspect migration task logs and the failed promotion workflow before rerunning.
The deployment result retains the migration exit status and task diagnostics.

`migrate.lock_attempt` records each observed work step's terminal outcome and
lock waits, including requested mode, table, wait duration, and blocker activity
with query fingerprints. Attempt counts include bounded statement retries. Fingerprints strip literals and quoted identifiers before
truncation. Existing `migrate.phase_duration` and
`migrate.online_step_duration` records include `retriesSpent`; these fields use
the existing log pipeline and require no additional metrics. Lock inspection is
sampled, so waits shorter than the inspection interval may not be observed.

## Staging Verification

`deploy-staging.yml` executes its trusted workflow from `main`. A normal
pinned `sha` must be a full SHA contained by `main`. Release proofs instead
supply `release_candidate=true`, `release_ref=vX.Y.Z-rc.N` and the exact release
pull request head. The candidate verifier checks that commit against its merge
base on `main` (`git merge-base <rc-sha> origin/main`), so later unrelated
merges do not invalidate it. The complete base-to-RC range includes the version
bump and every release correction. With `release_ref`, staging
uses the RC manifest's API and staging web digests and skips its build jobs.

When staging is off, an RC proof starts it through `staging-power.yml` with a
2 h lease and waits for readiness before promotion. Other staging dispatches
still refuse an off environment. After promotion the deployment is
`in_progress`; gating web and API chat smokes must pass before it becomes
`success`. `staging/verified` records the result on the exact deployed SHA and
links to its workflow run. Promotion resets the status to `pending`; failed or
incomplete smokes record `failure` on a healthy environment. A gap on the API
or web origin of up to 60 seconds warns when journeys pass, while a longer
gap, a different deployment or any gap alongside failed journeys records
`error` (environment interrupted). For a current RC, the first interrupted
attempt automatically repeats the same run’s failed jobs once. On the
repeat, such an interruption records `failure` with the affected origin and
duration.
Before each write, the workflow rechecks the
newest run and status owner, so a superseded proof cannot overwrite its
replacement's status. The API model-turn smoke remains report-only.

Staging is off between proofs, so data a scheduled job keeps fresh (such as the
sanctions lists, stale 48 h after their last verification) can be stale when a
proof starts. A deployed journey that reads such data names itself to
`/smoke/scheduled-jobs/journey-prerequisites`, which brings the jobs declared
for it in `apps/api/src/lib/smoke-session/journey-prerequisites.ts` ahead of
every other due job and reports each one's latest run. The journey waits up to
31 minutes for those runs and fails with the run's error, or the list's own
failure code when a run cannot refresh what the journey reads.

If a successful refresh job records a transport or access failure for a
previously verified, now stale EU list, the staging journey checks the
Commission feed independently without credentials. A refusal, server error
or redirect loop produces a warning. The API must report that exact stale
edition as unavailable, return no EU matches, withhold overall clearance,
and screen another list verified during the run. A reachable feed, an
inconclusive probe, a failed job, a held update or a parsing error still
blocks promotion. Production freshness limits remain unchanged.

The route has the same smoke-secret and staging-origin gates as `/smoke/scheduled-jobs`.

Hosted deployment configuration must set `DEPLOY_ENVIRONMENT=staging` on the
staging API and `DEPLOY_ENVIRONMENT=production` on the production API. The marker
is independent of the image's build mode. It is optional at API startup: when
absent, `/ready` returns `deployEnvironment: null` and server analytics omit
`deploy_environment`. A configured value is returned by `/ready` and stamped on
server analytics events. Hosted deployment verification requires the expected
marker as well as the exact commit SHA; an unset or mismatched marker blocks
verification. Configure it in the hosted deployment before promoting these
images. Self-hosted and local runtimes can leave it unset.

The repository variable `STAGING_STATE` declares environment prerequisites as
JSON. Missing keys (or an unset variable) mean on: every check gates. The allowed
keys are `corpus_index` (`on` or `off`), `corpus_reads` (`all` or `search-only`)
and `rollout` (`on` or `knowledge-web-pending`). Unknown keys, invalid values, and malformed JSON fail
closed. Set it explicitly when a prerequisite is unavailable:

```sh
gh variable set STAGING_STATE --repo stella/stella --body '{"corpus_index":"off","rollout":"knowledge-web-pending"}'
```

Return all checks to gating with:

```sh
gh variable delete STAGING_STATE --repo stella/stella
```

Only the public-law hydration check becomes report-only when `corpus_index=off`;
only Public Knowledge API/web flag consistency becomes report-only when
`rollout=knowledge-web-pending`. `corpus_reads=search-only` declares a staging
environment that serves case-law search but no legislation index or coverage
snapshot: those two preflight probes still run and report, the case-law search
probe still gates, and the MCP journeys that need the missing reads do not run.
Once both probes answer, the MCP journeys run and gate again. Assertions still run, and failures retain their
Playwright traces and report. Every smoke run logs the dispositions and reasons
and writes them to the step summary. Other test failures and runner errors gate.
Visitor route checks are skipped with an explicit reason when the web side is
disabled during a declared pending rollout; undeclared mismatches still gate.
This declaration records prerequisites; it does not infer state from responses
or change deployed feature flags.

## Creating A Release

A release is proved on the release branch before production changes. Its RC and
final tags point at the same commit; the final release promotes the images built
by the RC run.

1. Start with a clean checkout of a commit on `main`, green CI, and reviewed
   migrations. Run `bun run marketing:stale`; `bun run marketing:reshoot`
   re-records stale captures (see
   `apps/landing/public/media/products/README.md`).
2. Run `bun run release:maintenance`. It derives the next patch version from
   the newest final `vX.Y.Z` tag, applies pending changesets, writes `VERSION`
   and `docs/changelog/vX.Y.Z.md`, moves the desktop support floor (see
   [Desktop Support](#desktop-support)), creates one release commit on
   `release/vX.Y.Z`, and opens `chore: release vX.Y.Z` into `main`. An earlier
   open release pull request blocks another cut. The cut runs on any commit on
   the fetched `main`'s first-parent history, not only its tip: check out the
   newest one with green `main/heavy` and `main/pr-depth`, and later merges
   wait for the next release. Any other commit is refused. The command runs
   the existing pre-cut heavy, dependency-audit, npm-publish-lag,
   deploy-env-contract and desktop-support-floor gates before writing. The
   heavy gate passes when `main/heavy` and `main/pr-depth` are green on the
   base commit. When neither
   has failed there, it also accepts the proof the release health check applies
   to `main` commits that carry no release-candidate tag: a merge-group receipt
   that `scripts/check-release-receipt-coverage.sh` reports as covering them.
   Any other answer keeps both statuses required. This proof is for the cut
   only; finalization still requires both statuses on the RC commit (step 5).
   The npm gate checks that same newest final tag, regardless of main's
   `VERSION`. When `VERSION` is ahead of every final tag, a release pull request
   merged before its final tag; the cut then takes the next patch after
   `VERSION` and folds that untagged version's notes into the new changelog.
   If that version's final tag lands during the cut, the cut refuses; run it again.
   `--allow-unproven-main` permits missing heavy evidence at the cut only;
   dependency waivers require `WAIVE_DEPENDENCY_AUDIT=true` and
   `WAIVER_REASON='<reason>'`. `--refresh` is for a release branch that
   main was merged into; see below.
3. Opening or updating that pull request starts `release-proof.yml`, which
   dispatches `release-tag.yml` with `mode=rc` and the exact head SHA. The tag
   workflow verifies the candidate against its merge base with `main` and runs the release
   gates, including changelog and CLI coupling. It refuses an existing final
   tag. Otherwise it allocates `vX.Y.Z-rc.N`, where `N` is one greater than the
   highest existing RC number. A tag already on this SHA is reused. `VERSION`
   stays `X.Y.Z`; the RC suffix belongs to the tag.
4. `release.yml` accepts the RC only while its commit is the open release pull
   request's head. It builds and smokes the multi-architecture API image with
   `STELLA_VERSION=X.Y.Z`, builds both hosted web images and the extension ZIP,
   and creates a draft prerelease with the immutable manifest. It boots the
   exact production web image, fetches its index and three hashed assets, and
   checks that its configuration differs from staging only in declared
   environment keys.
5. The RC run dispatches staging with `release_ref` and its exact SHA. Staging
   promotes the manifest digests without building, then runs its existing
   smokes. The RC run also dispatches `main-heavy.yml` and `main-pr-depth.yml`
   for that SHA. Finalization requires trusted green `staging/verified`,
   `main/heavy` and `main/pr-depth` evidence on the exact RC commit. A later
   `main` commit or tree-equivalent commit cannot replace it.
6. Completion of those proof workflows invokes `release-tag.yml`'s `finalize`
   job. It rechecks release health, finds the RC tag on the proved SHA, pushes
   `vX.Y.Z` on that same SHA and publishes the RC prerelease. An existing final
   tag is a no-op. Finalization performs no dependency install or approval wait.
   A red proof produces no final tag or production promotion; pushing a fix to
   the release branch creates the next RC number and proves it again.
7. The final tag starts `release.yml` in alias mode. Build, image smoke and web
   build jobs do not run. It assigns the final image tags to the RC digests,
   creates the final manifest and draft release, and promotes production. The
   promote dispatch reuses a successful or active promotion for this release,
   or production already serving its SHA, before considering another dispatch.
   Production migrations run inside the infra promotion; rollout waits for
   them to finish. Both API `/ready` and web `version.json` must report the
   release SHA, and API `/ready` must report `deployEnvironment: production`.
   Staging proof verification requires `deployEnvironment: staging`.
8. After production verification, separate idempotent jobs publish the GitHub
   release with `--latest=false`, advance image `:latest` aliases to the proved
   digests, and start release health if that ref has no health run. Rerunning a
   partially failed final run checks those receipts and completes missing work.
   `release-complete` reports missing synchronous receipts: production,
   published release, image `:latest` aliases and health-run dispatch. It does
   not wait for the separate npm or desktop workflows, or the health window.
9. `publish-npm.yml` and `release-desktop.yml` accept a successful
   `promote-production` job for that exact ref even if another job made the
   overall release run red. RC runs publish no npm versions or dist-tags.
   Stable npm publication checks out the exact RC-proved release SHA, builds
   and packs the CLI using the unchanged version-codegen and trusted-publishing
   workflow, then runs the plain-Node smoke and production compatibility canary
   on that tarball. It also packs every workspace dependency of the CLI whose
   version at that SHA npm does not serve yet: the smoke and canary install
   those from this release's tarballs, and they publish before the CLI, in
   dependency order. Dependencies npm already serves come from the registry,
   so a rerun after a partial publish resumes with what is left.
   The CLI's standalone executables come first: all five platforms are built,
   signed and started on a clean runner, then published together with their
   checksums as the GitHub release `cli-v<version>`, and only then does the CLI
   go to npm. One platform that fails holds that CLI version back on npm, and
   the next cut's npm-publish-lag gate names the failed job. Rerun the failed
   jobs when the cause was the runner or a service. A cause in the source needs
   a new CLI version, because the publication builds the release commit: list
   the version that stays unpublished, with the reason, in
   `scripts/withheld-npm-versions.json`, which takes a maintainer's explicit
   approval, and fix the source under the next version. The files of a public
   `cli-v` release are never replaced.
   Stable CLI publication accepts the release commit only once the release
   pull request has merged into `main` from its release branch, with a head
   that is that commit or descends from it. While that pull request is
   open the publication ends without publishing, and
   `release-npm-catch-up.yml` dispatches the CLI publication for the final tag
   once the pull request lands, if npm does not serve the tag's CLI version
   yet. It decides on the merge and on each publication's completion, and
   stays out while the final run or its publication is still going, so only
   one path publishes; the next cut's npm-publish-lag gate catches anything
   still missing.
   Package versions remain Changesets-owned. Desktop reruns
   resume the build or carry-forward path and its publication steps. GitHub
   Latest advances only after the desktop assets are ready.
10. Leave the release pull request open through staging and finalization.
    The tag workflow queues it automatically once the final tag points at
    the exact PR head. The queue checks that identity before accepting a
    stable version bump. Later CLI changesets on `main` wait for the next cut.
    The release-branch commit is not an ancestor of `main`. The
    squash merge does not retag, rebuild or refresh the release branch. Autofix
    leaves `release/v*` heads untouched, and their branch rules prohibit force
    pushes and deletion. `main` does not require a branch to be up to date, so
    never update the release branch only to catch up with `main`: the merge
    moves the source the recording attestations hash, which leaves them stale,
    and it drops auto-merge.

Final-run retries also accept the same release pull request after its squash
merge, provided its recorded head still equals the RC SHA. New RC tags require
an open release pull request. Changelog corrections can be pushed as later
commits to produce the next RC; executable fixes land on main first and reach
the release branch by merging main into it. After such a merge, commit the
merge and run `bun run release:maintenance --refresh` on `release/vX.Y.Z`
(it refuses any other branch and a version already tagged). It versions the
changesets main brought, keeps or writes the release's marker
`.changeset/release-vX.Y.Z.md` (a plain `changeset:version` would consume
it), adds their notes to the
release changelog, and runs the changelog, recording provenance and CLI
coupling checks. If provenance reports changed recordings, refresh their
attestations with `scripts/verify-marketing-recordings.ts`. Commit the files
and push; the next head becomes the next candidate. The RC gate refuses a
candidate that still holds a pending changeset bumping a package, naming this
command; empty changesets, such as the marker, pass. Every candidate verifies
the full range from that merge base.

A pull request that changes `VERSION` or migrations also runs
`migration-upgrade-rehearsal`: it starts with the schema of the release
production currently serves, fills registered high-volume tables with
scale-shaped rows, and follows a deploy's order under a budget. It runs this
commit's `migrate --online=finalized` (schema migrations and finalized online
entries), then boots that served release's own API image against the upgraded
database and requires readiness within 120 seconds: production keeps serving
it, and keeps replacing its tasks, until the candidate rolls out, so what a
deploy runs before its rollout must stay compatible with the previous
release's startup checks (expand first; contract in a later release, or in a
pending online entry). A refusal fails the job naming the startup check that
refused and the migrations this commit applied. It then rolls out this
commit's own API image against the same database and keeps it serving, its
scheduler running, while the pending online drain (`db:drain-pending-online`)
runs beside it: a deploy starts the drain only once its rollout is accepted,
and a pending repair's admission can wait on a worker only that release's
scheduler runs. A drain unit held by a signal whose owning scheduler job a
running scheduler will not run (left due and unclaimed, disabled, or parked
on that release) is set aside and named, and the drain fails instead of
waiting out its budget; a paused job, or a deployment with no scheduler
running, keeps the unit held. With the rollout stopped, it reruns the full migration
entrypoint to prove a fixed point with
every online repair checked, and checks schema parity. Its summary records the
base release and timings. `scripts/rehearse-migration-upgrade.sh` runs the rehearsal locally
against an empty database, from the release named in `REHEARSAL_BASE_REF`.

The job asks production which release it serves
(`scripts/migration-rehearsal-base.ts`): two reads in a row must name the
commit of one stable tag, or the job fails before the rehearsal starts. It
reads again at the end. A promotion in between is a warning on a pull request
and in the merge queue, and fails the rehearsal of a release candidate. While
production gives no usable answer, the repository variable
`MIGRATION_REHEARSAL_BASE` can name the base as `vX.Y.Z until
YYYY-MM-DDTHH:MM:SSZ`, at most 24 hours ahead; an expired value, a later one or
an unknown tag fails the job, and the summary says when the variable was used.
Only whoever runs the promotion sets it. In any other repository the committed
release record names the base, and production is not asked.

- The 24 hours are judged when the job runs: a value set further ahead fails
  now and becomes valid once its end is within a day.
- During a rollout production gives two different answers: the variable does not
  apply, the job fails and must run again.
- When the variable named the base and production still gives no usable answer
  at the end, the job only warns. Whoever promotes must then compare the base
  with the served release by hand.

That record, `apps/landing/src/data/changelog-release-dates.json`, runs one
release behind: a release enters it with the next release pull request.
`scripts/check-online-migration-lifecycle.ts` reads it on purpose. Do not make
that check punctual without also checking that the pending online drain has
finished: it looks only at the release, and an entry must not be finalized
while its work is still being built.

The CLI coupling gate refuses a pending changeset naming `@stll/cli`, a CLI
version behind npm's `latest`, or a version equal to `latest` whose generated
contract differs from the published tarball. Maintenance preparation consumes
all pending changesets in its release commit. A hand-prepared release needs
`bun run changeset:version` in the same commit and an empty changeset beside the
generated bumps. Non-maintenance releases also require a screenshot or video in
the changelog note; see `docs/changelog/README.md`.

After stable publication, `release-health.yml` waits until 60 minutes after
publication, then compares production-only `release_failure_window` events with
the previous stable release. Only events stamped with
`deploy_environment=production` count; staging and unstamped events are
excluded. An `unclassified`
failure, or a new handler/error-class/code fingerprint occurring at least three
times, makes the release unhealthy; an unavailable query makes it inconclusive.
A healthy verdict also requires a fresh successful runtime check from the
configured deployment repository. The check covers service readiness,
deployment alarms and recent web errors. Missing evidence or a failed check
makes an otherwise healthy result inconclusive (`runtime_unverified`). A check
that found no free runner within 45 minutes is inconclusive as
`runtime_not_started`: it says nothing about the release, so dispatch the health
workflow again. For `runtime_unverified`, inspect the private runtime run first.
The workflow uploads `release-health.json` and alerts on a non-healthy verdict.
It uses `POSTHOG_RELEASE_HEALTH_API_KEY` for query read and
`POSTHOG_PROJECT_ID` to identify the project.

The next production promotion refuses while the previous release is unhealthy,
inconclusive or without a verdict, however old it is. After investigating,
re-dispatch `release.yml` with `acknowledge_unhealthy_release` naming that previous
release. Changing `packages/cli/package.json` on `main` does not publish the CLI;
manual publication is recovery-only and requires the stable release currently
served by production.

### Desktop starts before publication

For a new stable desktop build, the release workflow records the IDs and
SHA-256 digests of the previous and candidate assets. It starts the signed
versions in order on fresh macOS and Windows runners. Both must show a
window at the expected version. The second launch must reuse the sample
account and public device key, data directory and existing log. This check
covers startup only. It does not exercise document or clipboard recovery.

A runner that never reaches its first step gets one replacement. A failed
application check stops publication. The previous updater feed and GitHub
Latest remain in place. The candidate installers are available on the
versioned release. Web and API deployment proceeds independently.

If installer upload stops partway through, rerun the failed build jobs.
Each platform reads the live updater feed immediately before upload. A
partial upload can finish while the feed still serves the previous version.
If the feed is unavailable, restore it before retrying. Once the feed serves
the same or a newer desktop version, the build stops. Each channel uses
its own feed. Only HTTP 404 indicates a first upload. Stable startup checks
still require a previous signed release. Carry-forward skips the build.

If the feed was already written, use `gh run rerun RUN_ID --failed` to
finish the remaining steps without rebuilding installers. The stable
publication step resumes invalidation for an identical version and platform
map. Otherwise it requires the previous desktop version checked at startup.

If a startup check stops publication, inspect the failed platform job.
Use the numeric run ID from the Actions URL. Choose one command from a
checkout of the workflow revision with GitHub CLI access to Actions.

- To continue after addressing the cause, run
  `bash scripts/desktop-starts/recover.sh continue RUN_ID`. This reruns
  **Check desktop inputs** and its dependent jobs. Both platforms must pass
  on the original assets and production must still serve the release.
- To abandon this run, run
  `bash scripts/desktop-starts/recover.sh drop RUN_ID`. This deletes its
  check receipt. It leaves the signed assets and both public pointers alone.

The receipt expires after 30 days. If it is missing, or an installer has
changed, start a new release. These commands apply only before manifest
publication. If GitHub runners are unavailable during an urgent release,
the only way to change the check is a normal reviewed workflow pull request.

## Package Versions

Package versions come from `.changeset/*.md`, and two flows apply them:

- `bun run release:maintenance` applies every pending entry in the release
  commit. The release therefore carries the package versions, package
  changelogs and deleted entries the version pull request would have produced,
  summarized under "Packages" in `docs/changelog/vX.Y.Z.md`, plus an empty
  changeset for the generated bumps themselves. Nothing stays pending, so the
  CLI coupling gate has nothing to refuse.
- `.github/workflows/release-pr.yml` maintains a Version Packages pull request
  for package releases between application releases. It stands down while a
  ready pull request into `main` is open whose title starts with
  `chore: release v` and whose head branch lives in this repository, since that
  release applies the same entries; `workflow_dispatch` runs it anyway.

Both run the repository's `changeset:version` script, so neither can produce a
different bump than the other.

Maintenance package bullets contain the first prose paragraph and link each
package to its full `CHANGELOG.md` at the application release tag. Tables,
lists, code blocks and later paragraphs remain in the package changelog.
Changeset frontmatter remains authoritative for package bumps and attribution;
release preparation does not infer package relevance from accumulated changes.

### Publishing shared packages between releases

Shared npm packages normally ship with the application release. The Version
Packages pull request opens with auto-merge off. Routine updates can show
`version-waiting` while the required `ci-result` remains outstanding.

For an explicitly approved publication before the next release, confirm with
the release operator that no release is underway. Check for open
`release/v*` pull requests, including drafts. If any are open, wait.
Review the changesets and package versions on the updater bot's
`changeset-release/main` pull request into `main`. Get approval for that
exact commit, then enable auto-merge using its full SHA:

```sh
gh pr merge changeset-release/main --auto --match-head-commit "$approved_sha"
```

This starts full CI. Let the required checks and merge queue finish before
starting a release. If the head changes, check the new diff and obtain fresh
approval. Merging publishes eligible shared packages through the normal
push to `main`. The CLI follows its separate release checks below.

## API and CLI Compatibility

MCP protected-resource discovery publishes `stella_contract`, containing a
wire-protocol number, an additive server revision, and versioned capabilities.
The CLI bakes its supported protocols, minimum server revision, and required
capabilities into a generated snapshot. Package versions are deliberately not
part of that contract. `scopes_supported` remains the authoritative OAuth
resource-scope list.

Evolve the contract with these rules:

- Increment the revision only for additive server behavior. An older CLI must
  continue to work against every newer revision of its protocol.
- Increment a capability version only when the newer implementation still
  satisfies the older capability contract. Use a new capability name for a
  breaking feature change.
- Increment the protocol only for a breaking wire change. A CLI may list more
  than one supported protocol during a migration.

Before expanding the CLI contract:

1. Add the API behavior and scopes, then update the API revision or capability.
2. Regenerate and commit the CLI contract snapshot.
3. Let the release commit apply the changeset, or use the approved publication
   procedure above, so the CLI carries its new version.
4. Ship that API in a stable release.
5. Let the post-release exact-tarball canary publish the CLI.

A stable release therefore has one of two shapes, and the coupling check
refuses every other:

- Unchanged: the commit's CLI version is npm's `latest` and its generated
  contract surface equals the published tarball. The published CLI keeps
  working; the release may only add server behavior.
- Coupled: the commit's CLI version is newer than anything published. The
  server change may drop behavior the previous CLI relied on, and
  `publish-npm.yml` publishes the new CLI as soon as production serves the
  release. Between promotion and publication the previous CLI can fail
  against production; that window is minutes and is the whole cost of a
  non-additive change, so keep such changes rare and batch them into one
  coupled release.

The legacy `stella_compatibility` package-version range remains frozen for
clients published before protocol negotiation. New CLIs prefer
`stella_contract`, so routine package bumps need no corresponding API edit.
Update notices resolve npm's `latest` release directly; the API owns only its
independent minimum-supported-version policy.

The CLI intersects ordinary login requests with the authorization server's
advertised scopes, so an older server remains usable for capabilities it
actually supports. Explicitly requested scopes remain requirements and fail
before browser authorization when unavailable.

CI enforces the cross-boundary invariants as one contract: the API must satisfy
the CLI's generated protocol, revision, and capability requirements, and every
packaged CLI scope must exist in the API's OAuth and MCP scope sets. The
canaried tarball's SHA-256 checksum is verified again in the isolated OIDC
publishing job, so npm receives those exact bytes.

## Desktop Support

A desktop build is supported until a newer build has been published for 30
days. The API then refuses it: its requests are answered with HTTP 426 and
`client_too_old`, naming the minimum version.

- The floor is `minimumVersion` in
  `apps/api/src/lib/mcp-connectors/desktop-support-floor.json`: the newest
  desktop build published at least `supportDays` days ago. A release that
  republished the previous desktop build (see
  `scripts/detect-desktop-release-changes.sh`) is never the floor, so the floor
  cannot exceed the build the updater offers.
- `bun run release:maintenance` moves the floor: it computes the version as of
  the cut and writes the file in the release commit, so no one raises it by
  hand. Publication times come from
  `apps/landing/src/data/changelog-release-dates.json`, desktop builds from the
  tags in the checkout.
- The pre-cut gate `scripts/check-desktop-support-floor.ts` refuses only what
  the cut cannot repair: a committed floor that is no promoted release or lies
  above every published desktop build, publication times that do not parse, and
  a checkout without the tags. A floor that is due to move passes, in the cut
  and in the release rehearsal. The release candidate check admits the file
  only when it names a promoted release.
- A refused desktop learns it when it opens a document or links an account.
  Opening a document runs the updater, which installs the newest build; when
  none installs, the desktop says that it needs an update. A refused account
  link says the same on the web page that started it. Edit sessions the desktop
  already holds keep saving and finishing, so no edit waits on the update. The
  updater reads the public download feed, not the connected server, so it works
  against a self-hosted server too.
- Where an administrator turned in-app updates off (`DisableUpdates`), the
  administrator deploys a supported build; see
  `apps/desktop/docs/managed-deployment.md`.
- Desktop builds before 0.9.59 send no version and are not refused. A build made
  from a checkout reports the workspace version `0.0.1` and is always accepted.

## Mobile preview

Preview updates follow the production release when server code differs.
Mobile Release Plan checks the production readiness commit against a published
stable tag and selects the newest main snapshot with matching API inputs.
A completed stable release requests another plan on main. The summary shows
why an update waits when production or the release history cannot be verified.

The comparison follows both Bun workspace graphs from `@stll/api`. It omits
tests and documentation because they do not run in the service. Release
preparation stamps workspace versions in manifests and the lockfile, the
CLI's printed version, and the desktop support floor's minimum client version.
These identify packages and desktop clients independently of the phone API.
Other source, support policy fields, dependencies, resolutions, integrity
hashes and patches still count.

Preview TestFlight builds and over-the-air updates share one queue. Each
checks the selected commit before checkout and again before upload, including
manual runs. Successful runs record the built commit in the run title or,
for a manual main build, the run's head SHA. A rollback leaves the newer
preview in place and reports the mismatch. To inspect the current plan
without releasing, leave the promotion field empty.
