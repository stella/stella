import { Result } from "better-result";
import { eq } from "drizzle-orm";
import { open } from "node:fs/promises";

import type { StoredRawReader } from "@stll/case-law-ingestion-core/ingestion-types";
import { printError } from "@stll/errors";
import { runScriptWithErrorOutput } from "@stll/errors/script-error";

import { caseLawSources } from "@/api/db/schema";
/**
 * Re-parse decisions a source already ingested, from the raw payload stored
 * with each of them, without fetching anything from the publisher.
 *
 * The payload every ingest writes to object storage
 * (`case_law_decisions.source_raw_s3_key`) is what makes this local: a
 * parser change can be applied to stored decisions instead of waiting for a
 * rate-limited re-crawl. Each re-parsed result goes through the ingestion
 * pipeline's own `processDecision`, so corpus-object storage, the content
 * hash, the search projection's staleness marker and citation extraction all
 * behave exactly as they do on a crawl.
 *
 *   # what a run would change, writing nothing (the default)
 *   bun run src/scripts/replay-case-law-source.ts --adapter eu-ecj --limit 20
 *
 *   # one decision, by the publisher id the adapter stored in metadata
 *   bun run src/scripts/replay-case-law-source.ts --adapter eu-ecj \
 *     --celex 62022CJ0123 --apply
 *
 *   # one court after deploying a parser improvement for that court
 *   bun run src/scripts/replay-case-law-source.ts --adapter cz-nss \
 *     --court "Nejvyšší správní soud" --apply
 *
 *   # take back rows whose stored payload re-parses to no document at all
 *   bun run src/scripts/replay-case-law-source.ts --adapter eu-ecj \
 *     --withdraw-rejected --apply
 *
 *   # every decision of the source, with no cap on the run
 *   bun run src/scripts/replay-case-law-source.ts --adapter eu-ecj --all --apply
 *
 *   # resume where an interrupted run stopped
 *   bun run src/scripts/replay-case-law-source.ts --adapter eu-ecj \
 *     --after <decisionId> --apply
 *
 *   # only the decisions one parser version wrote
 *   bun run src/scripts/replay-case-law-source.ts --adapter sk-courts \
 *     --parser-version <n> --all --results-out <private path>
 *
 *   # every row's outcome to a file, not only the summary's sample
 *   bun run src/scripts/replay-case-law-source.ts --adapter sk-courts --all \
 *     --results-out /tmp/sk-courts-replay.jsonl
 *
 * Not a scheduled job: it runs when a parser changes, under an operator who
 * reads the report.
 */
import { getAdapter } from "@/api/handlers/case-law/ingestion/adapters/adapter-registry";
import {
  countReplayability,
  REPLAY_ROW_OUTCOME,
  replayCapability,
  replayCaseLawSource,
  type ReplayRowReport,
  type ReplayRunReport,
  type ReplayVisitBound,
  runWithReplayLease,
} from "@/api/handlers/case-law/ingestion/replay";
import { parseReplayArguments } from "@/api/handlers/case-law/ingestion/replay-arguments";
import { enterCaseLawMaintenanceLane } from "@/api/lib/case-law/maintenance-lane";
import { withCaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import {
  readS3ObjectIfPresent,
  refreshCorpusS3,
  refreshS3,
} from "@/api/lib/s3";

type PrintReplayReportOptions = {
  report: ReplayRunReport;
  bound: ReplayVisitBound;
  apply: boolean;
};

const printReplayReport = ({
  report,
  bound,
  apply,
}: PrintReplayReportOptions): void => {
  console.log("--- outcomes ---");
  for (const [outcome, count] of Object.entries(report.outcomes)) {
    console.log(`${outcome.padEnd(20)} ${count}`);
  }
  // Counted for a withdrawn row too: the reason it was withdrawn is the
  // rejection its re-parse reported.
  if (Object.values(report.rejections).some((count) => count > 0)) {
    console.log("--- rejections ---");
    for (const [rejection, count] of Object.entries(report.rejections)) {
      console.log(`${rejection.padEnd(20)} ${count}`);
    }
  }
  for (const problem of report.problems) {
    console.log(
      `${problem.outcome}: ${problem.caseNumber} (${problem.language}) ${problem.id} ${problem.detail ?? ""}`,
    );
  }
  // The outcome counts above cover every row; only the listing is capped.
  if (report.omittedProblems > 0) {
    console.log(`and ${report.omittedProblems} more problem rows, not listed`);
  }
  console.log(
    `visited:             ${report.visited} of ${bound.type === "all" ? "all" : `at most ${bound.limit}`}`,
  );
  if (report.resumeAfter !== null) {
    console.log(`resume with:         --after ${report.resumeAfter}`);
  }
  if (report.haltReason !== null) {
    console.log(`halted:              ${report.haltReason}`);
  }
  if (!apply) {
    console.log(
      `would withdraw:      ${report.outcomes[REPLAY_ROW_OUTCOME.WOULD_WITHDRAW]}`,
    );
    console.log("Dry run: nothing was written. Re-run with --apply.");
  }
};

// Hold the maintenance lane before the first statement: operator passes over
// the case-law tables serialize here instead of deadlocking on row locks.
const runCaseLawSourceReplay = async (): Promise<void> => {
  const { ingestionDb } = await enterCaseLawMaintenanceLane();

  const MINUTE_MS = 60_000;
  /** A stored payload is one document; nothing here should take longer. */
  const STORED_RAW_READ_TIMEOUT_MS = 30_000;

  const parsed = parseReplayArguments(process.argv.slice(2));
  if (Result.isError(parsed)) {
    printError(parsed.error);
    process.exit(1);
  }
  const {
    adapterKey,
    after,
    apply,
    bound,
    leaseWaitMinutes,
    pageSize,
    rejectionPolicy,
    resultsOut,
    scope,
  } = parsed.value;

  const adapter = getAdapter(adapterKey);
  if (!adapter) {
    console.error(`Unknown adapter: ${adapterKey}`);
    process.exit(1);
  }

  // Said out loud, because "nothing replayed" and "this adapter cannot replay"
  // read the same in a summary, and only one of them means the decisions have
  // to be re-fetched from the publisher.
  const UNSUPPORTED_ADAPTER_MESSAGE = (key: string): string =>
    `Adapter ${key} cannot re-parse a stored payload: its stored raw does not ` +
    "map one payload to one decision. These decisions can only be re-parsed " +
    "by re-crawling the source.";

  // Refused here as well as inside the run, so an unsupported adapter costs no
  // database connection, no object-store client and no ingestion lease.
  const capability = replayCapability(adapter);
  if (capability.type === "unsupported") {
    console.error(UNSUPPORTED_ADAPTER_MESSAGE(capability.adapterKey));
    process.exit(1);
  }

  // Opened before the object stores and the lease. A path that already
  // exists is refused rather than appended to, so one file never mixes two
  // runs.
  const resultsFile =
    resultsOut === null ? null : await open(resultsOut, "wx", 0o600);

  const recordRow =
    resultsFile === null
      ? undefined
      : async (row: ReplayRowReport): Promise<void> => {
          await resultsFile.appendFile(
            `${JSON.stringify({
              id: row.id,
              caseNumber: row.caseNumber,
              language: row.language,
              outcome: row.outcome,
              rejection: row.rejection ?? null,
              detail: row.detail ?? null,
              // What a dry run's write would change: flags and lengths only.
              fieldPreview: row.fieldPreview ?? null,
            })}\n`,
          );
        };

  await refreshS3();
  await refreshCorpusS3();

  const source = (
    await ingestionDb((tx) =>
      tx
        .select({ id: caseLawSources.id, name: caseLawSources.name })
        .from(caseLawSources)
        .where(eq(caseLawSources.adapterKey, adapterKey))
        .limit(1),
    )
  ).at(0);

  if (!source) {
    console.error(`No case-law source configured for adapter ${adapterKey}`);
    process.exit(1);
  }

  const split = await countReplayability({
    scopedDb: ingestionDb,
    sourceId: source.id,
    scope,
  });
  console.log(`=== REPLAY ${adapterKey} (${source.name}) ===`);
  console.log(`mode:                ${apply ? "apply" : "dry run"}`);
  console.log(`rejected rows:       ${rejectionPolicy}`);
  console.log(`replayable locally:  ${split.storedLocally}`);
  console.log(`needs a re-fetch:    ${split.needsRefetch}`);
  if (scope.type === "celex") {
    console.log(`targeting celex:     ${scope.celex}`);
  }
  if (scope.type === "court") {
    console.log(`targeting court:     ${scope.court}`);
  }
  if (scope.type === "parser-version") {
    console.log(`targeting version:   ${scope.parserVersion}`);
  }

  // `null` only where the store confirmed it holds no such object, which is a
  // durable fact about that decision. A timeout, a refused credential or a
  // dropped connection is raised instead: it says nothing about the row, and
  // recording it as an absent payload would let a resume step over rows whose
  // payloads are there.
  const readStoredRaw: StoredRawReader = async (key) => {
    const bytes = await readS3ObjectIfPresent(
      key,
      AbortSignal.timeout(STORED_RAW_READ_TIMEOUT_MS),
    );
    return bytes === null ? null : new Uint8Array(bytes);
  };

  // A writing run takes the source's ingestion lease: it allocates observation
  // orders from the same counter a crawl does, and the two must not interleave.
  // A dry run writes nothing and takes nothing.
  const runReplay = async (
    sourceLease: Parameters<typeof replayCaseLawSource>[0]["sourceLease"],
  ) =>
    await Result.tryPromise({
      try: async () =>
        await replayCaseLawSource({
          adapter,
          scopedDb: ingestionDb,
          sourceId: source.id,
          readStoredRaw,
          sourceLease,
          bound,
          pageSize,
          after,
          scope,
          rejectionPolicy,
          recordRow,
        }),
      catch: (cause) => cause,
    });
  const acquisition = apply
    ? await runWithReplayLease({
        run: async () =>
          await withCaseLawSourceIngestionLease(
            { scopedDb: ingestionDb, sourceId: source.id },
            runReplay,
          ),
        waitBudgetMs: leaseWaitMinutes * MINUTE_MS,
        onWaitStart: () => {
          console.log(
            `lease held:          waiting up to ${leaseWaitMinutes} min for the running ingestion to release ${adapterKey}`,
          );
        },
      })
    : null;

  if (acquisition?.type === "unavailable") {
    console.error(
      `Source ${adapterKey} is being ingested right now (lease held). Retry later.`,
    );
    process.exit(1);
  }
  if (acquisition !== null && acquisition.waitedMs > 0) {
    console.log(
      `lease wait:          ${String(acquisition.waitedMs / 1000)} s before the replay ran`,
    );
  }
  const replayed =
    acquisition?.type === "completed"
      ? acquisition.value
      : await runReplay(null);

  await resultsFile?.close();

  if (Result.isError(replayed)) {
    printError("Replay failed:", replayed.error);
    process.exit(1);
  }
  if (replayed.value.type === "unsupported") {
    console.error(UNSUPPORTED_ADAPTER_MESSAGE(replayed.value.adapterKey));
    process.exit(1);
  }
  if (replayed.value.type === "unknown-boundary") {
    console.error(
      `--after ${replayed.value.after} is outside the selected ${scope.type} scope for ${adapterKey}. ` +
        "Resume from an id this scope's own run reported.",
    );
    process.exit(1);
  }
  const { report } = replayed.value;

  printReplayReport({ report, bound, apply });

  process.exit(report.haltReason === null ? 0 : 1);
};

await runScriptWithErrorOutput(runCaseLawSourceReplay);
