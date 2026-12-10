# Regenerate pull request outputs

Merge current main into the pull request branch before using this workflow.
Dispatch on that branch: the workflow verifies that its run SHA is the current
head of the selected open, same-repository pull request.

```sh
gh workflow run autofix.yml --repo stella/stella --ref <branch> \
  -f pr=<number> -f generator=<generator-id>
```

The registry in `scripts/pr-regeneration.ts` declares each command, required
services and allowed output paths. Supported IDs:

- `query-plan-contracts`: runs the complete owning query-plan test with
  `STELLA_UPDATE_PLAN_CONTRACTS=1`. It uses the existing PGlite fixture and updates
  both the contracts and workspace RLS plan fixture.
- `migration-restamp`: runs `bun scripts/migration-restamp.ts --write --base origin/main`,
  which moves each migration the branch adds past main's newest, with every
  file named after it and every reference to it. Its check admits only those
  moves and name rewrites: each moved migration is one the branch adds, keeps
  its order and SQL and lands after main's newest, and no old name remains.
  `.github/workflows/migration-restamp-armed.yml` dispatches it once per head
  for each armed pull request a newer main migration has passed, so an armed
  pull request needs no hand re-stamp; the push keeps the arm. Its runs queue
  in one group, and each reads every armed pull request.
- `chat-transcripts`: runs `bun --cwd=apps/api run gen:chat-transcripts`, which
  records every recorded-conversation scenario again through the real send
  pipeline on the PGlite fixture. It rewrites only
  `apps/web/src/components/chat/__fixtures__/recorded-conversations/*.gen.json`
  and deletes a recording whose scenario is gone. Use it when a TanStack AI or
  provider SDK update changes the stream protocol.

The workflow rejects changes outside the selected generator's outputs (for
`migration-restamp`, anything beyond the moves and rewrites), verifies
the head again before handoff, and uses the existing autofix App to sign and push
the generated commit. These generators require no external services.

Repository-wide rule inputs are declared in
`.github/global-rule-inputs.json`. Keep its sorted globs and change-scoped script
exceptions current when changing lint configuration, classification policy, or a
static-check guard; the declaration lets the merge queue require those changes to
be tested against a fresh main branch.

## Resolve derived-file merge conflicts locally

From a clean pull request checkout with its existing dependencies available:

```sh
git fetch origin main
bun run resolve-derived
# Or choose a fetched base explicitly:
# bun run resolve-derived --main <ref>
git diff --cached
git commit -S -m "chore: merge main and regenerate derived files"
```

The command uses `scripts/generated-conflicts.ts`, the same planner and
`scripts/generated-files.ts` registry as the generated-conflict CI workflows.
It starts a normal merge, regenerates eligible outputs from the merged sources,
and stages the result without committing or pushing. Humans and automation use
the same command; normal commit hooks and signing still apply. Repository rerere
settings remain active, and regeneration replaces any replayed output resolution.
No merge driver setup or dependency installation is required by this command.

Source conflicts, reviewed translations, ratchet allowances, classification
policy, snapshots and competing lockfile pins require a deliberate resolution.
The planner refuses a merge containing any unsupported conflict before changing
the checkout. Independent `bun.lock` changes preserve both parents' existing pins
through the existing three-way lockfile resolver.

A generator failure or an edit outside its declared outputs stops the command
with the merge pending for inspection. Use `git merge --abort` to restore tracked
files; inspect newly generated untracked files separately. A successful run also
leaves the merge pending until its staged diff is reviewed and committed.
