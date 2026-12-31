Run `bun run test:perf` from `apps/api` with `DATABASE_URL` pointing to a
fresh, migrated PostgreSQL 18 database. The suite measures every read budget
in `apps/api/src/lib/db/read-budgets.ts` with `EXPLAIN (ANALYZE, BUFFERS)` and
fails when a measurement exceeds its budget or has a plan shape that cannot
scale. Budgets are absolute: nothing is
recorded, and nothing is compared with an earlier run, so a statement that has
been expensive for weeks fails as surely as a new one. The primary metric is
the root shared hit-plus-read block count; child counters already contribute
to the root and are not added again.

The analyzer walks every measured statement. It rejects sequential scans on
large (or undeclared) relations, lossy bitmap heap scans, nested loops with
more than 1,000 unbounded outer rows, sort/hash spills, and execution time
that would exceed one quarter of the measured owner's runtime statement
deadline after scaling. Every measurement also has a fixed 10-second execution-
time guard. An owner without its own deadline is a typed finding.
The fixture represents 1% of the production-shape population, so its
documented scale factor is 100. Time is a coarse deadline guard rather than a
benchmark; pages and plan shape are the deterministic gates. The suite does
not use the in-process database.

Tenant and corpus profiles run in fresh databases cloned from the migrated
template; each fixture database is dropped after its clients close. The
corpus is seeded once per run into a kept database (`corpus-template.ts`),
and each corpus test measures its own clone of it, dropped after the suite. The
coverage profile grows the indexed decision corpus in one database clone.
Each size uses a fresh measurement connection and rebuilds counts and pending
deltas from scratch. The freshness check reads the public population queue,
so the queue seed and its cleanup also stay in the clone.
The schema tables use explicit `VACUUM (ANALYZE)` after seeding, with
autovacuum off for their short lifetime.

- Tenant profiles (`small`, `growth`, `seed.ts`): document search as `stella`
  under row security, with 3,000 and 100,000 documents and 200 matches in
  each. One percent of growth rows belong to the selected matter. The
  growth profile also rejects sequential scans on `search_documents`; both
  reject per-row policy subplans. A restrictive policy fixture adds a
  correlated relation probe, which must show as a per-row subplan at both
  sizes and exceed the budget on the growth profile, independently of the
  shape check.
- The corpus profile (`corpus-seed.ts`): public corpus tables in production's
  shape at a fraction of its size, measured as the owner role scheduled jobs
  run as. Statements run against it with fixed inputs. A scheduled job is
  measured per run: its registered task runs once through a client that
  records every statement, and each recorded statement is analyzed. A
  statement whose plan modifies rows, or that calls a routine listed in
  `QUERY_PERF_WRITING_FUNCTIONS`, is a write; every other statement is a read.
  A statement that calls any other volatile function is refused until the
  function is listed as a writer or as one that changes no row, and a session
  advisory lock may be taken only on a session that ends with its run.
  The job's `reads.pages` bounds its read pages; a job that writes declares
  `writes` (pages per written row and a per-run ceiling), a job that writes
  nothing declares none, and `combinedPagesPerRun` keeps an existing whole-run
  envelope. Rows written come from the plan's row counts, not from returned
  rows. Each case-law
  scenario (a converged generation, and a generation whose whole queue is
  waiting) exists at one size and at twice that size; the run must stay in
  its budget at both and read the same pages at both (10% plus 64 pages for
  a deeper index), so a read that grows with the corpus fails however small
  the fixture is. A job that measures its own fixed batch at two history sizes
  must also keep the rows its plans read and then discard flat (10% plus 64
  rows): the discard shows a scan of the whole history before its pages do. A
  sequential scan of a table of at most 8 pages does not count.
  A third scenario serves three generations at once (two
  jurisdictions flipped to their own), each with a queue past the freshness
  report's scan cap, so a cap applied per generation instead of per run goes
  over the budget.

- Redaction tombstone backfill (`redaction-tombstone-seed.ts`): a full
  50-decision audit page at 15,000 and 30,000 audited decisions, search rows,
  reserved uploads and scheduler rows; each population has decision ids of its
  own, so no earlier run's desired states apply. Repair, inline-raw and settled cohorts
  exercise the registered v3 task, including its separate publisher-payload
  cleanup update. Historical rows are loaded with their current guards restored
  before measurement; cursor advancement, cleanup reservations, audit timestamps
  and a non-audited live control prove the work happened. The standalone
  `redaction-tombstones.test.ts` uses an independent clone name; the same
  scenarios are registered in the corpus gate.
- Bounded reads (`bounded-reads.test.ts`): reads that must touch the rows of
  their page however large the set they walk, measured by rows touched
  rather than pages or time. The work meter (`work-meter.ts`) runs a read in
  a rolled-back transaction and reads PostgreSQL's per-transaction counters
  per relation (tuples read by sequential scans, fetched through indexes,
  inserted, updated and deleted, and index entries read), so it also counts
  what runs inside a SQL function. The skewed fixture (`skewed-fixture.ts`)
  holds one large parent, a few medium ones, many small ones and an empty
  one, with about 30 % dead tuples and production planner statistics, at 1x
  and 4x. A work unit is one counter step: an index entry read and the heap
  fetch it leads to are two units. Each read stays within four units per row
  of its configured page limit at both scales, whatever it returns (a tail
  page that returns 40 rows of a 100-row limit may touch 400 units), and
  touches at 4x no more than 1.2 times the units it touched at 1x, plus 16
  units. A read must touch its declared table, directly or through one of
  its indexes, runs without parallel workers (whose reads miss the
  transaction's counters), and is measured on its own copy of the seeded
  fixture.

- Matter search scorecard (`global-search-score.test.ts`): the hits, counts,
  facets and previews an owner, a member and an external user get, measured
  as whole calls under row security. `global-search-cases.ts` generates the
  calls: every surface with every kind of query, then every pair of values a
  caller can combine. The office (`global-search-seed.ts`) starts with 200
  matters and 10,000 documents and grows one way at a time: documents nobody
  here may open, open matters, then open documents. Each call's pages, rows
  and statements may not rise above the committed baseline, and may grow
  between two sizes only by a fixed ratio (`judgeScoreGrowth`), whatever they
  cost at either. A growth over its limit is recorded with its owner and may
  only shrink. The last step, which only the nightly run measures, records the
  most a call may read there (`most`, with 1 % to spare) in place of a ratio: a call made cheaper
  on the small office alone would raise its ratio. What nobody may open must change no hit, count or order.
  The run up to 100,000 open documents needs `GLOBAL_SEARCH_SCORE_FULL=true`;
  without it the last step is left out, and the nightly test runs it. `GLOBAL_SEARCH_SCORE_OUTPUT` names a
  directory for the measured numbers, with the time of each call beside them.

- Owner's approval queue (`approval-queue.test.ts`): the first page and the
  count an owner reads, as the two routes send them, under row security. One
  firm has 300 matters, ten approvers and 1,000 submitted entries, ten of them
  naming an approver outside the matter. Both reads stay within their budgets
  beside 10,000 and 20,000 approved entries, read the same pages at both, and
  resolve the matters of each approver once, not once for each entry.

The corpus fixture uses 60,000-row generations and a 120,000-row twin (a 2x
scale factor); equal reads at both sizes establish the bound independently of
the total corpus size. The 10-second per-statement execution guard is below
the API pool's `DATABASE_STATEMENT_TIMEOUT_MS` source in
`apps/api/src/env-base-schema.ts`; the query-perf sessions install the same
30-second upper bound explicitly. Shared buffers, rather than timing, remain
the acceptance metric.

The corpus profile also checks the gate itself on every run: the freshness
report's former unbounded reads (`unbounded-freshness-fixture.ts`) must exceed
its budget, and the census-readiness revision checks must fail the scale rule.

The coverage profile (`coverage.test.ts`) clones the production source, decision
and facet tables into an isolated schema. It runs the actual coverage source
reader at 60,000 and 120,000 decisions per large source, including a source
whose every date precedes its docket filing year. Court facets cover the large
sources; a fourth source has twenty decisions and no cached facets, exercising
the exact fallback at both sizes. Every statement the reader issues is captured
and measured with `EXPLAIN (ANALYZE, BUFFERS)` under the refresh's 30-second
statement timeout. Its pages are those of the profile's own tables and indexes,
taken from the table counters around each run: reads inside functions count, and
the system catalog, which another session's schema changes can make a session
read again, does not. Combined reads must fit the
`statement.caseLaw.coverageSources` page budget and remain constant at both
sizes. Court rows must sum to the published totals, valid sources retain their
date endpoints, and rejected dates produce null bounds. The production online
coverage indexes are installed from their owning DDL exports.

A budget marked `overBudget` documents a statement that is over its budget
while a change is in progress; the suite then requires it to stay over, so the
marker is removed by the change that brings the statement under.

Each statement runs once to warm the cache, then five times; the maximum
block count is the measurement. Row counts must match exactly. Fixture
sessions use a 3-second lock timeout and a 30-second statement timeout. Each
profile shares one deadline across database creation, seed and measurements
(150 seconds for a tenant profile, 300 for each corpus test, 400 for the
scheduled jobs); teardown has its own 35-second deadline. The shared corpus
seed runs in `beforeAll` under its own 400-second hang guard, so no corpus
test's deadline pays for it. These deadlines are hang guards: a scheduled job
is judged by its pages, written rows and statements per run, and a run may
not issue more statements at the larger corpus size. Phase logs identify
pending work; seed step logs (`query_perf_seed_step`) show where the shared
seed and each coverage scenario's reseed spend their time. Failures dump
bounded activity and lock diagnostics through a separate connection.

Declarations are checked without a database by
`apps/api/src/lib/db/read-budgets.test.ts`: every scheduled job states its reads,
every MCP tool has a budget or an entry in the shrink-only ledger
`apps/api/src/lib/db/read-budgets-unmeasured.json`, and a job outside the shared
load governor stays under the per-run page ceiling.

Registry declarations live in one file per entry: read budgets and MCP tool
assignments under `src/lib/db/*-entries/`, and measurements, profiles, and owner
deadlines beside this file in `*-entries/`. Each file default-exports its entry;
its filename is the registry key. Add the corresponding profile and deadline
when adding a budget so total type coverage remains enforced.

Run `bun scripts/db-registry-entries.ts` from the repository root after adding or
removing entries, and commit the generated indices. Editing an existing entry
does not change an index. The indices contain only re-exports (and the aggregate
identity type projection). Independent additions at separate positions merge
normally. If adjacent exports conflict, retain both entry modules and regenerate
the index; never resolve generated exports by hand. Freshness and layout checks
reject inline declarations and stale indices. Measurement arrays sort by budget
id; lock ordering comes from declared ranks and chains. Filesystem enumeration
never determines execution order.
