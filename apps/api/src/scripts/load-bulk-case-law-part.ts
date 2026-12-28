/**
 * Load one extract part of the bulk case-law transform's output.
 *
 * bun /app/load-bulk-case-law-part.js --bucket <bucket>
 *   --extract-prefix operator-output/<extract prefix>/
 *   --output-prefix operator-output/us-case-law/transform/
 *   --part <part> --source-id <uuid> [--dry-run|--apply]
 *   [--writes insert|replace | --restore-run <run>] [--left-out-sha256 <sha256>]
 *   [--max-decisions <N>] [--chunk 500] [--chunk-floor 25] [--attempts 5] [--target-gate-hold-ms 1000]
 *
 * `--writes insert` (the default) loads the part's new decisions and leaves
 * every stored one alone. `--writes replace` writes over the stored decisions
 * whose content differs from the part's or which an older parser read, under
 * their own ids and slugs, and inserts nothing; it needs a transform run no
 * load has opened. Before each chunk writes, what it writes over is saved
 * under `<CASE_LAW_PRIOR_ROWS_PREFIX><run>/<part>/` of the same bucket; with
 * that setting unset, or a bucket other than the legal corpus's, neither a
 * replacement nor a restore starts.
 *
 * `--restore-run <run>` undoes the replacement that run's load made of the
 * part: it writes those saved states back over every decision that still
 * holds what the load wrote. One that was written other content since, was
 * taken down, or whose saved state the store or the tables no longer take is
 * left alone, logged (`case_law.bulk_restore.decision_left`) and counted by
 * its reason. It reads only the saves, not the transform's shards, and
 * running it again goes on where it stopped. Its dry run counts what it would
 * restore: it asks whether the files are there, and reads none.
 *
 * A part may leave out decisions because their payload could not be proven.
 * Somebody reads them first, one line each from the part's `ledger.json`:
 *   jq -c '.rows[] | select(.stage == "payload")
 *     | [.sourceDocumentId, .message, .raw.sha256]'
 * The message says why: a transform that reads its texts back begins it with
 * the check that failed (`absent-tokens: ...`), every other names what the
 * planner found wrong with the payload.
 * `--left-out-sha256` states the SHA-256 of those lines. Without it, or with
 * that of another list, neither a load nor its dry run starts; a part that
 * leaves out none refuses one. A decision left out is not written: one stored
 * before keeps its text.
 *
 * With --apply --writes insert, --max-decisions (1..500) stops before
 * tagging once this invocation commits N shard records. Skips and exceptions
 * advance the ledger and count. Transform omissions have no shard record.
 * Each acknowledged commit logs inserted ids, sources and publisher document ids.
 * Check any unreported shard range [fromRecord, toRecord) before resuming.
 * Omit the flag to resume through tagging.
 *
 * A dry run (the default) checks the part is complete and admitted, and
 * surveys what a load would write; it writes nothing. For a replacement it
 * counts the decisions by what would change: `textChanged`, `structureOnly`,
 * `parserVersionOnly`, `unchanged` and `held`, and names up to 30 of the
 * first by id (`textChangedSample`). `--apply` loads the
 * part chunk by chunk under the shared load governor, holding the case-law
 * maintenance lane for one chunk at a time; a stopped load names why, and
 * running it again resumes from the ledger. Every committed chunk logs
 * `case_law.bulk_load.chunk_committed`; the run ends with its summary.
 */
import { panic } from "better-result";

import { runScriptWithErrorOutput } from "@stll/errors/script-error";
import { Temporal } from "@stll/time";

import { resolveMaintenanceDatabase } from "@/api/db-url";
import { createDatabaseLoadVerdictReader } from "@/api/db/backfill-runtime";
import { CASE_LAW_BULK_LOAD_WRITES } from "@/api/db/schema";
import { corpusStorageMode, envBase } from "@/api/env-base";
import { courtListenerImport } from "@/api/handlers/case-law/ingestion/adapters/courtlistener/import";
import { prepareBulkChunk } from "@/api/handlers/case-law/ingestion/bulk-load/chunk";
import { governedRunExitCode } from "@/api/handlers/case-law/ingestion/bulk-load/chunk-governor";
import { restoreBulkLoadPart } from "@/api/handlers/case-law/ingestion/bulk-load/restore-part";
import {
  type BulkLoadRunOptions,
  MAX_PILOT_DECISIONS,
  runBulkLoadPart,
} from "@/api/handlers/case-law/ingestion/bulk-load/runner";
import { s3BulkPartObjects } from "@/api/handlers/case-law/ingestion/bulk-load/s3-part-objects";
import { createSafeId } from "@/api/lib/branded-types";
import {
  failOverranMaintenancePass,
  openCaseLawReadOnlySession,
  openMaintenanceLaneSession,
} from "@/api/lib/case-law/maintenance-lane";
import { foldCaseLawPopulationAfterChunk } from "@/api/lib/case-law/population-fold";
import {
  fenceCaseLawBulkLoadWrites,
  tryHoldCaseLawBulkLoadRun,
} from "@/api/lib/db/aggregate-lock";
import { assertCaseLawBulkLoadRunHeld } from "@/api/lib/db/case-law-bulk-load-run";
import { createRdsFreeStorageReader } from "@/api/lib/db/ebs-balance-reader";
import { CORPUS_UPLOAD_TRANSFER_MARGIN_MS } from "@/api/lib/legal-search/case-law-corpus-upload-intents";
import { putCorpusPacks } from "@/api/lib/legal-search/corpus-pack-writer";
import { CORPUS_UPLOAD_INTENT_LEASE_MS } from "@/api/lib/legal-search/corpus-upload-lease";
import { logger } from "@/api/lib/observability/logger";
import { brandPersistedCaseLawSourceId } from "@/api/lib/safe-id-boundaries";
import { schedulerBackfillConfig } from "@/api/lib/scheduler/backfill-config";
import {
  flagInteger,
  flagUuid,
  optionalFlagValue,
  readApplyFlag,
  rejectUnknownFlags,
  requiredFlagValue,
} from "@/api/scripts/repair-flags";
import { openScriptStop } from "@/api/scripts/script-stop";

import { openBoundedDatabaseObserver } from "../db/online-index-observer";

const USAGE =
  "load-bulk-case-law-part.js --bucket <bucket> --extract-prefix <prefix/> --output-prefix <prefix/> --part <part> --source-id <uuid> [--dry-run|--apply] [--writes insert|replace | --restore-run <run>] [--left-out-sha256 <sha256>] [--max-decisions <N>] [--chunk 500] [--chunk-floor 25] [--attempts 5] [--target-gate-hold-ms 1000]";
rejectUnknownFlags({
  known: [
    "bucket",
    "extract-prefix",
    "output-prefix",
    "part",
    "source-id",
    "writes",
    "restore-run",
    "left-out-sha256",
    "max-decisions",
    "chunk",
    "chunk-floor",
    "attempts",
    "target-gate-hold-ms",
  ],
  usage: USAGE,
  positionals: "reject",
});
const apply = readApplyFlag(USAGE);
const bucket = requiredFlagValue({ name: "bucket", usage: USAGE });
const extractPrefix = requiredFlagValue({
  name: "extract-prefix",
  usage: USAGE,
});
const outputPrefix = requiredFlagValue({ name: "output-prefix", usage: USAGE });
const part = requiredFlagValue({ name: "part", usage: USAGE });
const sourceId = brandPersistedCaseLawSourceId(
  flagUuid({ name: "source-id", usage: USAGE }) ??
    panic(`--source-id is required. ${USAGE}`),
);
const statedWrites = optionalFlagValue({
  fallback: "insert",
  name: "writes",
  usage: USAGE,
});
const writes =
  CASE_LAW_BULK_LOAD_WRITES.find((known) => known === statedWrites) ??
  panic(`--writes is insert or replace, not ${statedWrites}. ${USAGE}`);
const statedRestoreRun = optionalFlagValue({
  fallback: "",
  name: "restore-run",
  usage: USAGE,
});
const restoreRun = statedRestoreRun === "" ? null : statedRestoreRun;
if (
  restoreRun !== null &&
  optionalFlagValue({ fallback: "", name: "writes", usage: USAGE }) !== ""
) {
  panic(`--restore-run and --writes contradict each other; pass one. ${USAGE}`);
}
const maxDecisions = flagInteger({
  name: "max-decisions",
  fallback: 0,
  usage: USAGE,
});
if (
  maxDecisions !== 0 &&
  (!apply ||
    writes !== "insert" ||
    restoreRun !== null ||
    maxDecisions > MAX_PILOT_DECISIONS)
) {
  panic(
    `--max-decisions {1..${MAX_PILOT_DECISIONS}} requires --apply --writes insert. ${USAGE}`,
  );
}
const statedLeftOut = optionalFlagValue({
  fallback: "",
  name: "left-out-sha256",
  usage: USAGE,
});
const leftOutSha256 = statedLeftOut === "" ? null : statedLeftOut;
if (restoreRun !== null && leftOutSha256 !== null) {
  panic(`--restore-run reads no left-out decisions. ${USAGE}`);
}
const readPriorRowsPrefix = (): string =>
  envBase.CASE_LAW_PRIOR_ROWS_PREFIX ??
  panic(
    "CASE_LAW_PRIOR_ROWS_PREFIX is unset: set the prefix replaced decisions are saved under, then run this again.",
  );
/** The replaced rows' saves, for the runs that write or read them. */
const priorRowsPrefix =
  restoreRun !== null || writes === "replace" ? readPriorRowsPrefix() : null;
// Saves are written to the legal-corpus bucket and read back from `--bucket`.
if (
  priorRowsPrefix !== null &&
  bucket !== (envBase.LEGAL_CORPUS_S3_BUCKET ?? envBase.S3_BUCKET)
) {
  panic(`--bucket is not the legal-corpus bucket the saves go to. ${USAGE}`);
}
const initial = flagInteger({ name: "chunk", fallback: 500, usage: USAGE });
const floor = flagInteger({ name: "chunk-floor", fallback: 25, usage: USAGE });
const attempts = flagInteger({ name: "attempts", fallback: 5, usage: USAGE });
const config = schedulerBackfillConfig();
const targetGateHoldMs = flagInteger({
  name: "target-gate-hold-ms",
  fallback: config.targetDurationMs,
  usage: USAGE,
});
// The transform names the extract by its prefix's last segment.
const extract =
  extractPrefix.split("/").findLast((segment) => segment !== "") ??
  panic(`--extract-prefix names no extract. ${USAGE}`);
if (!extractPrefix.endsWith("/")) {
  panic(`--extract-prefix ends with a slash. ${USAGE}`);
}

/** Statements of a chunk: the settled writer's set statements for a whole chunk. */
const CHUNK_STATEMENT_TIMEOUT_MS = 120_000;
/** How long a chunk waits for the graph, or a row, before it is tried again. */
const CHUNK_LOCK_TIMEOUT_MS = 30_000;
/** The run mark's session answers catalog reads only, so its budgets stay short. */
const RUN_MARK_STATEMENT_TIMEOUT_MS = 30_000;
const RUN_MARK_LOCK_TIMEOUT_MS = 5000;
/** How long a chunk waits for the maintenance lane before it is tried again. */
const LANE_WAIT_MS = 10 * 60_000;

await runScriptWithErrorOutput(async () => {
  using stop = openScriptStop();
  const { url, ebs } = resolveMaintenanceDatabase();
  // A load marks its run for the whole process, so no index rebuild starts
  // beside it; the session stays open until the process exits, which
  // releases the mark. A dry run writes nothing and takes no mark.
  const runMark = apply
    ? await openBoundedDatabaseObserver({
        url,
        statementTimeoutMs: RUN_MARK_STATEMENT_TIMEOUT_MS,
        lockTimeoutMs: RUN_MARK_LOCK_TIMEOUT_MS,
        applicationName: "stella_case_law_bulk_load",
      })
    : undefined;
  if (runMark !== undefined && !(await tryHoldCaseLawBulkLoadRun(runMark))) {
    panic(
      "An index rebuild is running, so the load did not start. Run the part again once db:drain-pending-online --maintenance-unit=space-reclaim has stopped.",
    );
  }
  const reads = await openCaseLawReadOnlySession({
    reads: { listedFor: "src/scripts/load-bulk-case-law-part.ts" },
  });
  const s3 = s3BulkPartObjects({
    bucket,
    extractPrefix,
    signal: stop.signal,
  });
  const clock = () => Temporal.Now.instant().epochMilliseconds;
  const readVerdict = createDatabaseLoadVerdictReader({
    db: { transaction: async (work) => await reads.ingestionDb(work) },
    tableName: "case_law_decisions",
    config,
    clock,
    warn: logger.warn,
  });
  const subject = createSafeId<"systemScriptRun">();
  const lane = await openMaintenanceLaneSession({
    signal: stop.signal,
    statementTimeout: CHUNK_STATEMENT_TIMEOUT_MS,
    lockTimeout: CHUNK_LOCK_TIMEOUT_MS,
    clock,
  });
  const shared = {
    objects: s3.objects,
    extract,
    part,
    sourceId,
    adapterKey: courtListenerImport.key,
    jurisdiction: courtListenerImport.country,
    read: reads.ingestionDb,
    write: async (work) => {
      const mark = runMark ?? panic("A dry run writes nothing");
      const ran = await lane.enter({
        laneWaitMs: LANE_WAIT_MS,
        // A chunk that outlives its upload lease is aborted, and halved.
        workTimeoutMs: CORPUS_UPLOAD_INTENT_LEASE_MS,
        // Checked after the lane wait, right before the chunk writes; each
        // write transaction then holds the key itself.
        work: async ({ ingestionDb, rootDb }, signal) => {
          await assertCaseLawBulkLoadRunHeld(mark);
          return await work(fenceCaseLawBulkLoadWrites(ingestionDb), signal, {
            foldPopulation: async () =>
              await foldCaseLawPopulationAfterChunk({
                rootDb,
                subject,
                signal,
              }),
          });
        },
      });
      if (ran.status === "overran") {
        return failOverranMaintenancePass(ran);
      }
      return ran.status === "ran"
        ? {
            type: "ran",
            value: ran.value,
            timings: { laneMs: ran.laneMs, sessionOpenMs: ran.sessionOpenMs },
          }
        : { type: "busy" };
    },
    readFreeStorage: createRdsFreeStorageReader(ebs.instanceIdentifier),
    governor: {
      readVerdict: async () => await readVerdict(),
      config: { ...config, targetDurationMs: targetGateHoldMs },
      clock,
      // A stopped task ends a hold or a backoff at once.
      sleep: stop.sleep,
    },
    chunking: {
      initial,
      floor,
      attempts,
      leaseBudgetMs:
        CORPUS_UPLOAD_INTENT_LEASE_MS - CORPUS_UPLOAD_TRANSFER_MARGIN_MS,
    },
    dryRun: !apply,
    log: (event, fields) => {
      logger.info(event, { extract, part, ...fields });
    },
    signal: stop.signal,
  } satisfies Partial<BulkLoadRunOptions>;
  const loading =
    restoreRun === null
      ? runBulkLoadPart({
          ...shared,
          tagLoaded: s3.tagLoaded,
          readExtractManifest: s3.readExtractManifest,
          outputBucket: bucket,
          outputPrefix,
          leftOutSha256,
          ...(maxDecisions === 0 ? {} : { maxDecisions }),
          mode: corpusStorageMode(),
          writes,
          putPacks: async (options) =>
            await putCorpusPacks({
              ...options,
              s3Policy: {
                mode: "maintenance-strict",
                signal: options.signal ?? stop.signal,
              },
            }),
          priorRows:
            priorRowsPrefix === null
              ? null
              : { prefix: priorRowsPrefix, put: s3.putPrior },
          prepare: prepareBulkChunk,
        })
      : restoreBulkLoadPart({
          ...shared,
          priorRowsPrefix: readPriorRowsPrefix(),
          runId: restoreRun,
        });
  // The lane's backend is released whatever the load ended with.
  let outcome: Awaited<typeof loading>;
  try {
    outcome = await loading;
  } finally {
    await lane.close();
  }
  console.info(
    JSON.stringify({
      mode: apply ? "apply" : "dry-run",
      ...(restoreRun === null ? { writes } : { restoreRun }),
      outcome,
    }),
  );
  process.exit(
    outcome.type === "stopped" && outcome.stop.type === "limit-reached"
      ? 0
      : governedRunExitCode(outcome),
  );
});
