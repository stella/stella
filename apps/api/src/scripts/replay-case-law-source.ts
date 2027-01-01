import { Result } from "better-result";
import { and, eq, inArray } from "drizzle-orm";
import { open } from "node:fs/promises";

import { printError } from "@stll/errors";
import { runScriptWithErrorOutput } from "@stll/errors/script-error";

import { caseLawDecisions, caseLawSources } from "@/api/db/schema";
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
  type CaseLawReplayScope,
  countReplayability,
  REPLAY_ROW_OUTCOME,
  replayCapability,
  replayCaseLawSource,
  replayLeftWork,
  replayResultLine,
  type ReplayRowReport,
  type ReplayRunReport,
  type ReplayVisitBound,
  runWithReplayLease,
  UNVISITED_NAMED_REASON,
} from "@/api/handlers/case-law/ingestion/replay";
import { parseReplayArguments } from "@/api/handlers/case-law/ingestion/replay-arguments";
import {
  enterCaseLawMaintenanceLane,
  openCaseLawReadOnlySession,
} from "@/api/lib/case-law/maintenance-lane";
import { readAdmittedCaseLawPayload } from "@/api/lib/case-law/payload-read-admission";
import { withCaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import { registerSharedPublisherGate } from "@/api/lib/rate-limit/publisher-request-gate";
import { refreshCorpusS3, refreshS3 } from "@/api/lib/s3";
import { createStoredRawCliReader } from "@/api/scripts/stored-raw-cli";

type PrintReplayReportOptions = {
  report: ReplayRunReport;
  bound: ReplayVisitBound;
  apply: boolean;
  /** Whether a dry run previewed its rows, which it does into a results file. */
  previewed: boolean;
};

const printCitationTotals = (
  { citations, lawLinks }: ReplayRunReport,
  apply: boolean,
): void => {
  console.log("--- outgoing citations (distinct keys) ---");
  console.log(`rows compared:       ${citations.compared}`);
  console.log(`rows losing:         ${citations.losing}`);
  console.log(`lost:                ${citations.lost}`);
  console.log(`gained:              ${citations.gained}`);
  console.log(`accepted losses:     ${citations.accepted}`);
  // References with no stable key are never compared: their count is the
  // comparison's blind spot.
  console.log(
    `without a key:       ${citations.keyless.before} held, ${citations.keyless.after} after`,
  );
  if (!apply) {
    console.log("--- provision references (counted, not compared) ---");
    console.log(`rows re-extracted:   ${lawLinks.reextracted}`);
    console.log(`references held:     ${lawLinks.stored}`);
  }
};

const printReplayReport = ({
  report,
  bound,
  apply,
  previewed,
}: PrintReplayReportOptions): void => {
  console.log("--- outcomes ---");
  for (const [outcome, count] of Object.entries(report.outcomes)) {
    console.log(`${outcome.padEnd(20)} ${count}`);
  }
  // Within the outcomes above, never a rejection: the decision is kept and
  // only its observation recorded, its parser provenance unchanged.
  console.log(`${"kept observation".padEnd(20)} ${report.keptObservation}`);
  console.log("--- stored objects read without a digest to check ---");
  for (const [key, count] of Object.entries(report.unnamedPayloads)) {
    console.log(`${key.padEnd(20)} ${count}`);
  }
  // Counted for a withdrawn row too: the reason it was withdrawn is the
  // rejection its re-parse reported.
  if (Object.values(report.rejections).some((count) => count > 0)) {
    console.log("--- rejections ---");
    for (const [rejection, count] of Object.entries(report.rejections)) {
      console.log(`${rejection.padEnd(20)} ${count}`);
    }
  }
  if (Object.values(report.unwritten).some((count) => count > 0)) {
    console.log("--- not written ---");
    for (const [unwritten, count] of Object.entries(report.unwritten)) {
      console.log(`${unwritten.padEnd(20)} ${count}`);
    }
  }
  if (report.outcomes[REPLAY_ROW_OUTCOME.HELD_UNTIL_COMPLETE] > 0) {
    console.log(
      `${REPLAY_ROW_OUTCOME.HELD_UNTIL_COMPLETE}: citations or reviews whose stored document cannot derive them again (each row's detail says why); a complete observation of the decision clears them`,
    );
  }
  for (const problem of report.problems) {
    console.log(
      `${problem.outcome}: ${problem.caseNumber} (${problem.language}) ${problem.id} ${problem.detail ?? problem.unwritten ?? ""}`,
    );
  }
  // The outcome counts above cover every row; only the listing is capped.
  if (report.omittedProblems > 0) {
    console.log(`and ${report.omittedProblems} more problem rows, not listed`);
  }
  if (apply || previewed) {
    printCitationTotals(report, apply);
  } else {
    console.log("citations:           not compared; needs --results-out");
  }
  console.log(
    `visited:             ${report.visited} of ${bound.type === "all" ? "all" : `at most ${bound.limit}`}`,
  );
  if (report.unvisitedNamed === undefined) {
    if (report.resumeAfter !== null) {
      console.log(`resume with:         --after ${report.resumeAfter}`);
    }
  } else {
    // A named run resumes by naming what it did not reach (or could not
    // check): a cursor over the same list would report the visited ones as
    // not reached.
    const remaining = report.unvisitedNamed
      .filter(
        ({ reason }) =>
          reason === UNVISITED_NAMED_REASON.NOT_REACHED ||
          reason === UNVISITED_NAMED_REASON.UNCHECKED,
      )
      .map(({ id }) => id);
    if (remaining.length > 0) {
      console.log(`resume with:         --decision ${remaining.join(",")}`);
    }
  }
  if (report.haltReason !== null) {
    console.log(`halted:              ${report.haltReason}`);
  }
  if (report.unvisitedNamed !== undefined) {
    for (const { id, reason } of report.unvisitedNamed) {
      console.log(`not visited:         ${id} (${reason})`);
    }
  }
  if (!apply) {
    console.log(
      `would withdraw:      ${report.outcomes[REPLAY_ROW_OUTCOME.WOULD_WITHDRAW]}`,
    );
    console.log("Dry run: nothing was written. Re-run with --apply.");
  }
};

const unknownBoundaryMessage = (
  boundary: string,
  scope: CaseLawReplayScope,
  adapterKey: string,
): string =>
  `--after ${boundary} is outside the selected ${scope.type} scope for ${adapterKey}. ` +
  "Resume from an id this scope's own run reported.";

export const runCaseLawSourceReplay = async (
  argv: readonly string[],
): Promise<void> => {
  const MINUTE_MS = 60_000;

  const parsed = parseReplayArguments(argv);
  if (Result.isError(parsed)) {
    printError(parsed.error);
    process.exit(1);
  }
  const {
    adapterKey,
    after,
    apply,
    bound,
    citationLossPolicy,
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

  // A writing run holds the maintenance lane before its first statement:
  // operator passes over the case-law tables serialize there instead of
  // deadlocking on row locks. A dry run only reads, so it keeps nobody waiting.
  const { ingestionDb } = apply
    ? await enterCaseLawMaintenanceLane()
    : await openCaseLawReadOnlySession({ reads: "paged" });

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

  // A named decision of another source would be visited by no walk and look
  // like one that needed nothing; refused instead, before any work.
  if (scope.type === "decisions") {
    const held = new Set(
      (
        await ingestionDb((tx) =>
          tx
            .select({ id: caseLawDecisions.id })
            .from(caseLawDecisions)
            .where(
              and(
                eq(caseLawDecisions.sourceId, source.id),
                inArray(caseLawDecisions.id, [...scope.decisionIds]),
              ),
            ),
        )
      ).map(({ id }) => id),
    );
    const foreign = scope.decisionIds.filter((id) => !held.has(id));
    if (foreign.length > 0) {
      console.error(
        `--decision names decisions that are not ${adapterKey} decisions: ${foreign.join(", ")}`,
      );
      process.exit(1);
    }
  }

  // The preflight refuses a boundary outside the scope, so it runs first.
  const split = await countReplayability({
    scopedDb: ingestionDb,
    sourceId: source.id,
    scope,
    after,
    bound,
  });
  if (split.type === "unknown-boundary") {
    console.error(unknownBoundaryMessage(split.after, scope, adapterKey));
    process.exit(1);
  }

  // Opened once the source, any named decisions and the boundary are known,
  // so a refused run leaves no empty file behind, and before the object
  // stores and the lease. A path that already exists is refused rather than
  // appended to, so one file never mixes two runs.
  const resultsFile =
    resultsOut === null ? null : await open(resultsOut, "wx", 0o600);

  const recordRow =
    resultsFile === null
      ? undefined
      : async (row: ReplayRowReport): Promise<void> => {
          await resultsFile.appendFile(replayResultLine(row));
        };

  await refreshS3();
  await refreshCorpusS3();

  const counted = (count: number, atLeast: boolean): string =>
    atLeast ? `at least ${String(count)}` : String(count);
  console.log(`=== REPLAY ${adapterKey} (${source.name}) ===`);
  console.log(`mode:                ${apply ? "apply" : "dry run"}`);
  console.log(`rejected rows:       ${rejectionPolicy}`);
  console.log(`lost citations:      ${citationLossPolicy}`);
  console.log(
    `replayable locally:  ${counted(split.storedLocally, split.storedAtLeast)}`,
  );
  // Counted only between the rows this run walks: a payload-less tail past
  // its last one is never read, so it is not in the count.
  console.log(
    `re-fetch, in walk:   ${split.storedLocally === 0 ? "not counted (no row to walk)" : counted(split.needsRefetch, split.refetchAtLeast)}`,
  );
  if (scope.type === "celex") {
    console.log(`targeting celex:     ${scope.celex}`);
  }
  if (scope.type === "court") {
    console.log(`targeting court:     ${scope.court}`);
  }
  if (scope.type === "parser-version") {
    console.log(`targeting version:   ${scope.parserVersion}`);
  }
  if (scope.type === "decisions") {
    console.log(`targeting decisions: ${scope.decisionIds.length}`);
  }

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
          readStoredRaw: createStoredRawCliReader(readAdmittedCaseLawPayload, {
            reads: apply
              ? { listedFor: "src/scripts/replay-case-law-source.ts" }
              : "paged",
          }),
          sourceLease,
          // An operator's dry run says what each write would change, in
          // the results file; with none, there is nowhere to say it.
          fieldPreview: sourceLease === null && recordRow !== undefined,
          bound,
          pageSize,
          after,
          scope,
          rejectionPolicy,
          citationLossPolicy,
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
      unknownBoundaryMessage(replayed.value.after, scope, adapterKey),
    );
    process.exit(1);
  }
  const { report } = replayed.value;

  printReplayReport({
    report,
    bound,
    apply,
    previewed: resultsFile !== null,
  });

  process.exit(replayLeftWork(report) ? 1 : 0);
};

if (import.meta.main) {
  registerSharedPublisherGate();
  await runScriptWithErrorOutput(
    async () => await runCaseLawSourceReplay(process.argv.slice(2)),
  );
}
