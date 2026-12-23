/**
 * Link the documents one source publishes twice of one ruling, or unlink them.
 *
 * bun /app/link-source-twins.js --bucket <bucket> --pairs-key <key>
 *   --pairs-sha256 <sha256> --source-id <uuid> [--dry-run|--apply]
 *   [--action link|unlink] [--page 200]
 *
 * The file holds one JSON object a line: the document that stays and the
 * twins it answers for, each with the content hash its row held when the two
 * were compared. It is read whole and checked against `--pairs-sha256`.
 *
 * `--action link` (the default) retires each twin into its canonical: the id
 * keeps resolving, the copy leaves search and every public list, and nothing
 * is deleted. A pair whose rows hold other content by now is left alone,
 * logged (`case_law.source_twins.pair_left`) and counted by its reason.
 * To link, a file whose part is not loaded to its end by the run that made
 * it, both named by the key (`<run>/twins/<part>/twin-pairs.ndjson`), is
 * refused.
 * `--action unlink` puts the same pairs back as they were: the publisher
 * identity names the twin's own row again and the row is live. A file with
 * one line, under any key, undoes one group.
 *
 * A dry run (the default) counts where each pair stands and writes nothing.
 * `--apply` writes page by page under the shared load governor, holding the
 * case-law maintenance lane for one page at a time; a stopped run names why,
 * and running it again goes on where it stopped.
 */
import { panic } from "better-result";

import { sleep } from "@stll/concurrency/sleep";
import { runScriptWithErrorOutput } from "@stll/errors/script-error";
import { sha256Hex } from "@stll/sha256/bun";
import { Temporal } from "@stll/time";

import { createDatabaseLoadVerdictReader } from "@/api/db/backfill-runtime";
import type { Transaction } from "@/api/db/types";
import { governedRunExitCode } from "@/api/handlers/case-law/ingestion/bulk-load/chunk-governor";
import { isBulkPartLoadedTx } from "@/api/handlers/case-law/ingestion/bulk-load/ledger";
import { runExclusiveCitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import {
  failOverranMaintenancePass,
  openCaseLawReadOnlySession,
  openMaintenanceLaneSession,
} from "@/api/lib/case-law/maintenance-lane";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import { logger } from "@/api/lib/observability/logger";
import { readBucketObjectBoundedIfPresent } from "@/api/lib/s3";
import { brandPersistedCaseLawSourceId } from "@/api/lib/safe-id-boundaries";
import { schedulerBackfillConfig } from "@/api/lib/scheduler/backfill-config";
import {
  parseSourceTwinPairs,
  runSourceTwins,
  SOURCE_TWIN_ACTIONS,
  sourceTwinPartOf,
} from "@/api/scripts/link-source-twins-plan";
import {
  flagInteger,
  flagUuid,
  optionalFlagValue,
  readApplyFlag,
  rejectUnknownFlags,
  requiredFlagValue,
} from "@/api/scripts/repair-flags";

const USAGE =
  "link-source-twins.js --bucket <bucket> --pairs-key <key> --pairs-sha256 <sha256> --source-id <uuid> [--dry-run|--apply] [--action link|unlink] [--page 200]";
rejectUnknownFlags({
  known: ["bucket", "pairs-key", "pairs-sha256", "source-id", "action", "page"],
  usage: USAGE,
  positionals: "reject",
});
const apply = readApplyFlag(USAGE);
const bucket = requiredFlagValue({ name: "bucket", usage: USAGE });
const pairsKey = requiredFlagValue({ name: "pairs-key", usage: USAGE });
const pairsSha256 = requiredFlagValue({ name: "pairs-sha256", usage: USAGE });
const sourceId = brandPersistedCaseLawSourceId(
  flagUuid({ name: "source-id", usage: USAGE }) ??
    panic(`--source-id is required. ${USAGE}`),
);
const statedAction = optionalFlagValue({
  fallback: "link",
  name: "action",
  usage: USAGE,
});
const action =
  SOURCE_TWIN_ACTIONS.find((known) => known === statedAction) ??
  panic(`--action is link or unlink, not ${statedAction}. ${USAGE}`);
const namedPart = sourceTwinPartOf({ action, pairsKey });
const twinPart = namedPart.isErr()
  ? panic(`${namedPart.error.message}. ${USAGE}`)
  : namedPart.value;
const pageSize = flagInteger({ name: "page", fallback: 200, usage: USAGE });

/** A few hundred thousand pairs at a few hundred bytes a line. */
const PAIRS_MAX_BYTES = 512 * 1024 * 1024;
const PAIRS_READ_DEADLINE_MS = 5 * 60_000;
const PAGE_STATEMENT_TIMEOUT_MS = 60_000;
/** How long a page waits for the graph, or a row, before the run stops. */
const PAGE_LOCK_TIMEOUT_MS = 30_000;
const PAGE_WORK_TIMEOUT_MS = 5 * 60_000;
const LANE_WAIT_MS = 10 * 60_000;

await runScriptWithErrorOutput(async () => {
  const stop = new AbortController();
  process.once("SIGTERM", () => {
    stop.abort(new DOMException("The task was stopped", "AbortError"));
  });
  const readSignal = AbortSignal.any([
    stop.signal,
    AbortSignal.timeout(PAIRS_READ_DEADLINE_MS),
  ]);
  const file =
    (await readBucketObjectBoundedIfPresent({
      bucket,
      key: pairsKey,
      maxBytes: PAIRS_MAX_BYTES,
      signal: readSignal,
      s3Policy: { mode: "maintenance-strict", signal: readSignal },
    })) ?? panic(`${pairsKey} is not in the bucket`);
  const stored = sha256Hex(file);
  if (stored !== pairsSha256) {
    panic(`${pairsKey} holds ${stored}, not the file --pairs-sha256 names`);
  }
  const pairs = parseSourceTwinPairs(new TextDecoder().decode(file)).unwrap(
    "The pairs file the digest names is not a valid pairs file",
  );

  const clock = () => Temporal.Now.instant().epochMilliseconds;
  const config = schedulerBackfillConfig();
  const reads = await openCaseLawReadOnlySession();
  const readVerdict = createDatabaseLoadVerdictReader({
    db: { transaction: async (work) => await reads.ingestionDb(work) },
    tableName: "case_law_decisions",
    config,
    clock,
    warn: logger.warn,
  });
  const lane = await openMaintenanceLaneSession({
    signal: stop.signal,
    statementTimeout: PAGE_STATEMENT_TIMEOUT_MS,
    lockTimeout: PAGE_LOCK_TIMEOUT_MS,
    clock,
  });
  const linking = runSourceTwins({
    pairs,
    sourceId,
    action,
    dryRun: !apply,
    isPartLoaded: async (tx) =>
      await isBulkPartLoadedTx(tx, {
        sourceId,
        ...(twinPart ?? panic("Unlinking waits for no part")),
      }),
    pageSize,
    read: reads.ingestionDb,
    write: async (work) => {
      const ran = await lane.enter({
        laneWaitMs: LANE_WAIT_MS,
        workTimeoutMs: PAGE_WORK_TIMEOUT_MS,
        // The ingestion role may not delete an alias, which unlinking does.
        work: async ({ rootDb }) =>
          await runExclusiveCitationGraphTransaction(
            async <T>(run: (tx: Transaction) => Promise<T>): Promise<T> =>
              await withAggregateTransaction(rootDb, run),
            work,
          ),
      });
      if (ran.status === "overran") {
        return failOverranMaintenancePass(ran);
      }
      return ran.status === "ran"
        ? { type: "ran", value: ran.value }
        : { type: "busy" };
    },
    governor: {
      readVerdict: async () => await readVerdict(),
      config,
      clock,
      sleep: async (milliseconds) =>
        await sleep(milliseconds, { signal: stop.signal }),
    },
    log: (event, fields) => {
      logger.info(event, fields);
    },
    signal: stop.signal,
  });
  // The lane's backend is released whatever the run ended with.
  let outcome: Awaited<typeof linking>;
  try {
    outcome = await linking;
  } finally {
    await lane.close();
  }
  console.info(
    JSON.stringify({
      mode: apply ? "apply" : "dry-run",
      action,
      pairs: pairs.length,
      outcome,
    }),
  );
  process.exit(governedRunExitCode(outcome));
});
