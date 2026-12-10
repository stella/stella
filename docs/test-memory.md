# API test memory measurements

The API test memory workflow measures each test file in its own process, with one lane per shard. It runs in three shards on Sundays at 02:23 UTC and supports manual dispatch. Each shard also measures an empty test with the same preload. Its versioned JSON receipt records that baseline, operating system, architecture, Bun version, runner image, run ID, job, measurement time, shard, the number of files the shard owns, and failed measurements.

After the measure jobs of a run on `main` finish, even when a test failed, the workflow's refresh job runs the command below on every receipt that run uploaded against current `main` and opens a pull request titled `chore(ci): refresh API test memory profile` from `chore/refresh-api-test-memory`. The job fails if anything other than `apps/api/scripts/test-peak-rss.json` changed. A later run replaces the open pull request instead of opening another. Review the change report in the pull request body and the job summary before merging. A refresh that keeps any file's previous peak says so in a `Partial API test memory refresh` warning; the failed measure job also keeps the run red, so the scheduled-run alert reports it.

The table records when its run finished measuring (`measuredAt`); a refresh that keeps any previous row keeps the previous time, since those rows are that old. Once that is more than 14 days old, the API test runner (first shard only) emits a non-blocking `API test memory profile is stale` warning: merge the open refresh pull request or rerun the workflow.

To refresh by hand, download the artifacts of one run into `rss-artifacts`, then run from the repository root:

```sh
bun apps/api/scripts/refresh-test-peak-rss.ts rss-artifacts apps/api/scripts/test-peak-rss.json
```

The command recursively reads the JSON receipts of one run and writes a sorted, formatted table. Every file measured passing takes its new peak. A file whose test failed, or that a stopped or missing shard never reached, keeps its previous row, unless its failed run peaked higher (a test stopped at its deadline measured a lower bound), and the report lists it with the failed tests and incomplete shards. It writes nothing when no receipt arrived or no file passed, and it refuses mixed environments or runs, shards that disagree on the shard count, duplicate or overfull shards, invalid baselines, peaks or exit codes, malformed provenance, unsafe paths, and duplicates. The tree usually moved on since the run: tests deleted since are dropped, and tests added since stay unmeasured until the next run. It reports new, kept, raised, unmeasured and removed files and the largest relative peak change against the current table. Review the report and table diff before committing.

Batch composition uses the largest shard baseline plus each file's positive increase above its own shard baseline: `max(baselines) + sum(max(0, peak - fileBaseline))`. Peaks below their baseline are valid process noise. A shared batch's estimate stays within 70% of its class cap; an unmeasured file reserves 40% of that share. Measurements guide composition; runtime memory limits remain authoritative.

Increments do not add up for files that each boot an embedded Postgres: a finished file's database may still be resident when the next one boots, depending on how far the collector got. On hosted runners, one such pair peaked anywhere from 1300 MB to 2571 MB together, 550 MB above the sum of its solo peaks (1248 MB and 773 MB). Forcing a collection after each close released the first database but raised the pair's peak with the collection's own transient. So the planner also keeps the summed solo peaks of a batch's embedded-Postgres files, plus that measured 550 MB overlap allowance (`EMBEDDED_POSTGRES_OVERLAP_ALLOWANCE_MB`), within the class cap.

The runner warns when a shared batch's measured peak passes 80% of its cap: its plan came from a stale or missing measurement, so refresh the table before the batch nears the cap (warned at 90%, failed above 100%).

## Hung-process diagnostics

The API runner prints each child's timestamp, lane, PID and file list as soon as it starts, even when completed batch output is grouped. CI streams Turbo output and uploads an `api-test-diagnostics-<shard>` artifact on success, failure or cancellation. It includes the dry execution plan, task output, per-child JUnit XML, rolling raw logs, `active.json`, and `failure.json` when a watchdog or signal stops the run. Artifacts expire after seven days.

`API_TEST_ARTIFACT_DIR` selects the diagnostics directory (CI uses the runner temporary directory); local runs use a fresh temporary directory. Each child's two raw log segments total at most 4 MiB, preserving recent stdout/stderr. Timeout diagnostics print the last 16 KiB for every active child. `failure.json` preserves the active identities at the first stop; `active.json` reflects current processes. JUnit is written at child completion, so raw logs and the failure registry are the evidence for a child terminated before XML is produced.

Buffered console output retains at most four million characters per child and marks truncation. This bounds the runner's memory when a stuck child emits output continuously; ordinary batch output stays unchanged.

Each test child, snapshot builder and archive validator has a ten-minute wall-clock budget. A measured CI solo chat batch ran 254 tests in 250.9 seconds; ten minutes provides more than twice that observed duration, including import and cleanup headroom. This process budget supplements the existing 30-second Bun test timeout. The supervisor stops all work once, without retries, sends SIGTERM, then SIGKILL after ten seconds if necessary. A twenty-minute runner deadline reserves time before the CI job's twenty-five-minute limit for termination and artifact upload. Review the process budget against measured batch durations when suite size changes; do not raise it merely to hide a hang.

The dedicated memory workflow runs a serial per-file sweep with a two-hour job limit, so its runner deadline is 110 minutes. Child budgets and diagnostic behavior remain the same. On POSIX, each supervised child owns a separate process group; termination also reaches descendants that hold its output pipes.
