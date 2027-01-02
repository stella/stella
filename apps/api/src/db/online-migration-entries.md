# Online migration entries

Add an entry module in `online-migration-entries/`, checked with
`satisfies OnlineMigrationEntry`, and run
`bun scripts/generate-online-migration-entries.ts` from the repository root.
Commit the entry and its generated files. The export index
(`online-migration-entries.gen.ts`) contains no values; changing an existing
entry does not change it. The registry (`online-migration-entries.gen.json`)
states what each entry evaluates to: its id, type and lifecycle, and the name
and definition of every index it builds. Checks compare the registry between
commits, so an entry may be written in any form. A second index
(`online-maintenance-entries.gen.ts`) exports the maintenance entries alone, for
readers that must not reach every feature's entries.

Each entry has a stable descriptive id (its file name), a lifecycle, a phase
(`indexes`, `cutovers`, `replacements`, `repairs`, `maintenance`, or
`constraints`), that phase's values, and its place in the phase. A new entry
sets `introducedBy` to the folder name of the drizzle migration it belongs to,
for example `introducedBy: "20261207220247_case_law_held_attachment_declaring_index"`.
When the change adds no migration, name the newest one in `apps/api/drizzle`.
Entries run in migration folder order, two entries of one migration by id;
array order inside an entry preserves its owner's order. The restamp tool
gives a new migration a stamp after main's and moves `introducedBy` with it,
so no number is picked by hand and parallel branches cannot claim the same
place; an armed pull request is re-stamped automatically when main passes it. A migration an entry names always sorts after
every merged one: the migration identity check accepts an earlier stamp only
for migrations no entry names.

Entries that shipped before this rule keep their hand-picked integer
`revision`, recorded with its value in
`scripts/online-migration-legacy-revisions.json`. They run first, in revision
order. The ledger only shrinks: `scripts/check-online-migration-legacy-revisions.ts`
refuses an id or value the base branch does not hold. The generator loads each
entry and refuses a `revision` on an entry outside the ledger, a legacy entry
whose revision differs from the ledger, an `introducedBy` that names no
migration in `apps/api/drizzle`, and an id that differs from its file name.
Repair checkpoint names keep their meaning independently of this order.

The generator writes both files in a deterministic order, and its checker
requires an exact match. Independent additions at separate positions merge
normally. If adjacent additions conflict, keep both entry modules and
regenerate; never resolve the generated files by hand. Execution order always
comes from legacy revisions and then `introducedBy`, independently of export
order or filesystem enumeration.
Entry modules must have no side effects; importing them only declares work,
and the runner owns execution.

Use exported constants for unique-index dependencies in entry modules. For
example, a replacement entry imports `ONLINE_UNIQUE_INDEX_NAMES` from
`../online-unique-indexes` and declares its dependency as:

```ts
replacementNames: [ONLINE_UNIQUE_INDEX_NAMES.ACCOUNT_PROVIDER_ACCOUNT_ID_UIDX];
```

`bun scripts/check-online-index-dependencies.ts` checks entry modules along
with other consumers and rejects raw unique-index names.

A new entry is `lifecycle: "pending"`: its work may still be building after a
rollout. It becomes `"finalized"` once a promoted release carries the entry
unchanged; `bun scripts/check-online-migration-lifecycle.ts` (run by
`scripts/check-migrations.sh`) enforces this against the release in
`apps/landing/src/data/changelog-release-dates.json`. Work that code depends on
in the same release (for example an `ON CONFLICT` arbiter index) may be
finalized early only through a reasoned entry in
`scripts/online-migration-lifecycle-exemptions.json`; the exemption lapses
once the release carries the entry. The check compares the entry module, not
definitions it imports from shared modules: a finalized entry is built by
`migrate` inside the deploy, so a changed definition behind it still runs
before the new release serves.

A finalized index never becomes pending again, in its own entry or another; a
changed index takes a new name, or a cutover to its new definition. The same
check compares the registry with the base branch's for this, and takes two
definitions as one exactly when the migration runner does.

A new non-unique index on a high-volume table needs a query-plan contract that
scans it. When its reader can only ship a release later, list the index name
in `scripts/migration-index-awaiting-reader.json`. The entry then lands
pending without a contract, and the change that finalizes it removes the name
and adds the reader with its contract. `bun scripts/migration-index-readers.ts`
refuses a name that a plan already scans, that the base already held to a
reader, or that five promoted releases have shipped.

Indexes build before repairs run. An `indexes` entry whose rows a repair must
settle first names it: `requiredRepair: "repairs_<entry id with underscores>"`.
Every run then completes that repair before it builds those indexes, so a
database that skipped releases takes the same order. The repair entry holds one
repair and belongs to an earlier migration, and a finalized index names only a
finalized repair. Only a unique index names one, and no other repair may walk
that index. A repair that stops holds its index back and is named with it. Both
ship pending, and the drain builds them after the rollout; the index becomes
finalized only in a release after production has read the repair complete.

`migrate` builds every entry by default. `migrate --online=finalized` builds
only finalized entries and leaves pending ones to be built after the rollout.
Startup records an incomplete pending step as pending whatever migration is
newest, and still refuses an incomplete finalized index, cutover or retirement
outside its deploy window. Startup reads the catalog only and never reads a
repair; the migrate run and the drain below read repairs.

A repair's completion is read first under the online gate's reading budget.
One that runs past it is logged (`migrate.online_repair_probe_timed_out`)
and, once the disk balance admits one more read (the busy window paces walks,
not that read), read once more without a budget; that read decides whether
the repair is walked. A `migrate` run adds the names of the finalized repairs
it reads complete to a record in `database_backfill_states`; the write is a
union, so an overlapping run never drops a name. A later run reports a
recorded repair that reads incomplete from its rows as
`migrate.online_repair_regressed`. A repair no run has read complete yet, in
whatever order its migration merged, is never reported. The record only feeds
that report: one that is not a JSON list of names is read as empty with a
warning (`migrate.online_repair_settled_record_unreadable`) and replaced by
the next write.

After such a rollout, `bun run db:drain-pending-online` (in `apps/api`) builds
the pending entries one unit per session, in the phase's order, through the
same health gate as `migrate`. It never waits on the online lock: while a
migrate run holds it, the drain retries later. `runNextPendingOnlineUnit` is
the unit step it repeats. A repair a step reads complete is passed over for
the rest of the drain; one whose read the disk balance holds waits with the
held repairs.

A unit the gate defers is set aside for a pause while the units after it
build. One that never started waits the gate's delay, without limit. One that
started and was stopped waits at least 30 seconds, then 5, 15 and 60 minutes;
after the fifth stop it is set aside for the run with type `starts_spent`. The
drain writes its `online.pending_unit_blocked` line at that moment, once, and
exits 1 at the end. The count is kept in `database_backfill_states` as
`pending-online-unit:<kind>:<name>` with the definition it was counted for, so
a restarted drain counts on and a changed definition starts again at one. The
next drain starts a set-aside unit once; completing it clears its count and no
other. A count that cannot be read or written ends the run.

A stop in the ANALYZE of a table counts for that table
(`pending-online-unit:statistics:<table>`), not for the unit it ran in: a built
index is built. A repair that needs an index with an expression on that table
waits for the ANALYZE; every other unit starts without it. That count is
cleared when a run ends without having set the ANALYZE aside.

A policy, row-security or `NOT VALID` statement that only spent its lock
budget, with no statement run before it, has not started. A validation or a
declared function may lose a lock after it began, so it counts.

Every repair states the indexes it reads or installs on in `needsIndexes`, an
empty list for none. The corpus-wide pending-row backfills and the organization
keys derive theirs; a `workspaceSized` walk and any other repair write them
down. A repair that works from rows an earlier repair writes names that repair
in `needsRepairs`. Registry order alone is not enough: a later repair runs
while an earlier one is paused, held or set aside. A data repair after another
one of its migration always states the field: a non-empty list of repair names,
or `{ none }` carrying the reason when neither touches what the other does (an
empty list is refused by the type); a repair that only validates constraints
writes no row and states nothing. A `migrate` run that leaves a needed repair
held logs any repair that needs it as pending with that reason, adds it to the
held set so what needs it waits too, and goes on to the repairs after it. When
an unfinished pending repair names a finalized repair, the drain checks and
walks or waits on that finalized repair first so the pending one never runs
before it is complete. A repair already read complete in a drain counts as met
for every later repair that names it.

A repair, an index that requires a repair and the drop of a replaced index all
wait for what they need through one check: while that is set aside, the unit is
not started and is named with type `waits_for_unit` and the unit it needs. One
that is already complete waits for nothing.

Once a unit spent its starts, the drain waits for the units that never started,
or are held, for the longest configured busy window plus 60 minutes, then names
each with type `still_waiting` and ends. The time counts from the last
progress: a unit completed, stopped or set aside, or a held repair whose
checkpoint moved. Waiting out a busy window does not count; waiting for load
does. A unit set aside for its rows, or for a signal without an owner, sets no
limit. `--within-seconds=<seconds>` ends any drain that way as soon as nothing
can start before then.
