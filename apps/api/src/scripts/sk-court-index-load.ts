/**
 * Load the Slovak Supreme Administrative Court's decision index from a
 * finished walk: the text of every decision no source holds, and the court's
 * legal sentences and keywords for every decision that is held.
 *
 *   bun /app/sk-court-index-load.js --prefix operator-output/<folder>/ [--apply] [--limit n] [--ask-again]
 *   bun run src/scripts/sk-court-index-load.ts --dir <folder> [--apply] [--limit n] [--ask-again]
 *
 * The prefix of the legal-corpus bucket, or the folder, holds the `run.json`
 * that `sk-court-index-report --walk` finished. Without `--apply` nothing is requested or written; the plan is
 * printed and `load-plan.json` lists what stays out and why. With it, at most
 * `--limit` texts are read, one gated request at a time, and `load.json`
 * keeps the last outcome of every record over all runs of the walk. A run can
 * be repeated: a text already held is not read again, nor is one the index
 * lists no usable document for unless `--ask-again` is passed; one that failed
 * is, as is one whose corpus write did not finish, and a sentence whose
 * decision arrived since is attached. A refusal by the publisher or its robots
 * rules ends the run with an error before its next request.
 *
 * Every run with `--apply` writes all of the walk's sentence records again,
 * so load a walk with one large `--limit`, not with many small ones. The run
 * holds the maintenance lane from the end of its plan to its own end.
 *
 * Every record's reads and writes wait for the shared load governor, and no
 * request is sent while it holds. A run held past the governor's longest hold,
 * or stopped, saves `load.json` first; running it again goes on from there.
 *
 * Never run by a pull request, a deployment or a schedule: an operator runs it
 * with the owner's approval. Both source rows must exist with their terms.
 */
import { panic } from "better-result";
import { eq } from "drizzle-orm";
import { parseArgs } from "node:util";

import {
  IMPORT_SOURCE_KEYS,
  type ImportSourceKey,
} from "@stll/case-law-ingestion-core/ingestion-constants";
import { runScriptWithErrorOutput } from "@stll/errors/script-error";
import { Temporal } from "@stll/time";

import { createDatabaseLoadVerdictReader } from "@/api/db/backfill-runtime";
import type { ScopedDb } from "@/api/db/safe-db-types";
import { caseLawSources } from "@/api/db/schema";
import { createSkCollectionConnector } from "@/api/handlers/case-law/ingestion/adapters/sk-collections";
import { governedRunExitCode } from "@/api/handlers/case-law/ingestion/bulk-load/chunk-governor";
import { recordImportSnapshot } from "@/api/handlers/case-law/ingestion/import-snapshot";
import { underRenewingSourceLease } from "@/api/handlers/case-law/ingestion/source-record-writer";
import type { SafeId } from "@/api/lib/branded-types";
import {
  enterCaseLawMaintenanceLane,
  openCaseLawReadOnlySession,
} from "@/api/lib/case-law/maintenance-lane";
import {
  portalHoldsEcli,
  readSkCourtIndexHeldDecisions,
} from "@/api/lib/case-law/sk-court-index-held";
import {
  allowsDerivedAi,
  isRedistributable,
} from "@/api/lib/legal-search/corpus-source";
import { logger } from "@/api/lib/observability/logger";
import { registerSharedPublisherGate } from "@/api/lib/rate-limit/publisher-request-gate";
import { refreshCorpusS3, refreshS3 } from "@/api/lib/s3";
import { schedulerBackfillConfig } from "@/api/lib/scheduler/backfill-config";
import { flagInteger } from "@/api/scripts/repair-flags";
import { openScriptStop } from "@/api/scripts/script-stop";
import {
  extendSkCourtIndexLoadLedger,
  loadSkCourtIndex,
  openSkCourtIndexLoad,
  settleSkCourtIndexLoad,
  skCourtIndexLoadGovernor,
  type SkCourtIndexLoadOutcome,
  type SkCourtIndexLoadResult,
  summarizeSkCourtIndexTexts,
  textsToAskFor,
} from "@/api/scripts/sk-court-index-load-plan";
import {
  loadSkCourtIndexRun,
  openSkCourtIndexRunStore,
  requireCompleteSkCourtIndexRun,
  SK_COURT_INDEX_RUN_FILES,
  SkCourtIndexRunError,
} from "@/api/scripts/sk-court-index-run-file";

const USAGE =
  "Usage: bun run src/scripts/sk-court-index-load.ts (--dir <folder> | --prefix operator-output/<folder>/) [--apply] [--limit n] [--ask-again]\nEvery --apply run writes all sentence records again: prefer one large --limit to many small ones.";
const DEFAULT_LIMIT = 200;

/** The source's id, once its row states terms the load may write under. */
const requireSource = async (
  scopedDb: ScopedDb,
  adapterKey: ImportSourceKey,
): Promise<SafeId<"caseLawSource">> => {
  const source = (
    await scopedDb((tx) =>
      tx
        .select({
          id: caseLawSources.id,
          descriptor: caseLawSources.descriptor,
        })
        .from(caseLawSources)
        .where(eq(caseLawSources.adapterKey, adapterKey))
        .limit(1),
    )
  ).at(0);
  if (!source?.descriptor) {
    throw new SkCourtIndexRunError({
      message: `The ${adapterKey} source needs a row that states its terms`,
    });
  }
  if (
    !isRedistributable(source.descriptor) ||
    !allowsDerivedAi(source.descriptor)
  ) {
    throw new SkCourtIndexRunError({
      message: `The ${adapterKey} source's terms do not allow this load`,
    });
  }
  return source.id;
};

const printOutcomes = (
  kind: string,
  outcomes: readonly SkCourtIndexLoadOutcome[],
) => {
  const counts = new Map<string, number>();
  for (const outcome of outcomes) {
    const name =
      outcome.status === "incomplete"
        ? `${outcome.status}:${outcome.reason}`
        : outcome.status;
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  for (const [status, count] of counts) {
    console.info(`${kind} ${status}=${String(count)}`);
  }
};

registerSharedPublisherGate();

await runScriptWithErrorOutput(async () => {
  const { values } = parseArgs({
    options: {
      dir: { type: "string" },
      prefix: { type: "string" },
      apply: { type: "boolean", default: false },
      limit: { type: "string" },
      "ask-again": { type: "boolean", default: false },
    },
  });
  const { apply } = values;
  const store = openSkCourtIndexRunStore(values);
  const limit = flagInteger({
    fallback: DEFAULT_LIMIT,
    name: "limit",
    usage: USAGE,
  });
  const run = requireCompleteSkCourtIndexRun(await loadSkCourtIndexRun(store));
  const { ingestionDb: planDb } = await openCaseLawReadOnlySession({
    reads: "paged",
  });
  const { lane, ledger, plan } = await openSkCourtIndexLoad(run, {
    readHeld: async () =>
      await readSkCourtIndexHeldDecisions(planDb, run.entries),
    enterLane: async () => (apply ? await enterCaseLawMaintenanceLane() : null),
    readSaved: async () => await store.readJson(SK_COURT_INDEX_RUN_FILES.LOAD),
  });
  const unloaded = [...plan.texts, ...plan.unsettled];
  const texts = values["ask-again"]
    ? unloaded
    : textsToAskFor(unloaded, ledger);
  console.info(`texts=${String(plan.texts.length)}`);
  console.info(`texts_corpus_write_pending=${String(plan.unsettled.length)}`);
  console.info(`texts_to_ask_for=${String(texts.length)}`);
  console.info(`texts_already_loaded=${String(plan.alreadyLoaded)}`);
  console.info(`sentence_records=${String(plan.sentences.length)}`);
  console.info(`reported=${String(plan.reported.length)}`);
  await store.writeJson(SK_COURT_INDEX_RUN_FILES.LOAD_PLAN, {
    texts: texts.map(({ record }) => record.ecli),
    corpusWritePending: plan.unsettled.map(({ record }) => record.ecli),
    reported: plan.reported,
  });
  if (lane === null) {
    process.exit(0);
  }

  const { ingestionDb } = lane;
  const textSourceId = await requireSource(
    ingestionDb,
    IMPORT_SOURCE_KEYS.SK_NSS_INDEX,
  );
  const sentenceSourceId = await requireSource(
    ingestionDb,
    IMPORT_SOURCE_KEYS.SK_NSS_SENTENCES,
  );
  const stop = openScriptStop();
  const clock = () => Temporal.Now.instant().epochMilliseconds;
  await refreshS3();
  await refreshCorpusS3();
  const connector = createSkCollectionConnector({ status: "enabled" });
  const save = async ({
    end,
    sentences,
    texts: asked,
  }: SkCourtIndexLoadResult) => {
    const extended = extendSkCourtIndexLoadLedger(ledger, {
      sentences,
      texts: asked,
    });
    const summary = summarizeSkCourtIndexTexts(plan, extended, asked);
    await store.writeJson(SK_COURT_INDEX_RUN_FILES.LOAD, {
      ...extended,
      lastRun: end.status === "interrupted" ? { status: end.status } : end,
      textCounts: summary.counts,
    });
    return summary;
  };
  const underLeaseOf = (sourceId: SafeId<"caseLawSource">) =>
    underRenewingSourceLease({
      scopedDb: ingestionDb,
      sourceId,
      signal: stop.signal,
    });
  const loaded = await loadSkCourtIndex({ ...plan, texts }, limit, {
    readDecisionPdf: async (ecli, signal) =>
      await connector.readDecisionPdf({ run, ecli, signal }),
    portalHoldsEcli: async (ecli) =>
      await ingestionDb(async (tx) => await portalHoldsEcli(tx, ecli)),
    underTextLease: underLeaseOf(textSourceId),
    underSentenceLease: underLeaseOf(sentenceSourceId),
    governor: skCourtIndexLoadGovernor({
      config: schedulerBackfillConfig(),
      verdictReader: (config) => {
        const readVerdict = createDatabaseLoadVerdictReader({
          db: { transaction: async (work) => await ingestionDb(work) },
          tableName: "case_law_decisions",
          config,
          clock,
          warn: logger.warn,
        });
        return async () => await readVerdict();
      },
      clock,
      sleep: stop.sleep,
    }),
    onHold: (hold) => {
      logger.info("case_law.sk_court_index_load.governor_held", hold);
    },
  });
  const walkTexts = await settleSkCourtIndexLoad(loaded, {
    save,
    releaseLane: lane.release,
  });
  printOutcomes("text", loaded.texts);
  printOutcomes("sentences", loaded.sentences);
  for (const [status, count] of Object.entries(walkTexts.counts)) {
    console.info(`walk_text ${status}=${String(count)}`);
  }
  if (loaded.end.status === "held") {
    console.info(`stopped=governor verdict=${loaded.end.verdict}`);
    process.exit(governedRunExitCode({ type: "stopped" }));
  }
  switch (loaded.end.status) {
    case "finished":
      break;
    case "stopped":
      throw new SkCourtIndexRunError({
        message:
          "The load stopped after repeated failures; load.json lists them",
      });
    case "busy":
      throw new SkCourtIndexRunError({
        message: "Another run holds one of the two sources; retry later",
      });
    case "interrupted":
      throw loaded.end.cause;
    case "refused":
      throw new SkCourtIndexRunError({
        message: `The load was refused (${loaded.end.reason}) and stopped before its next request`,
      });
    default:
      loaded.end satisfies never;
      panic("Unhandled end of a load");
  }
  // Every text of the walk has its outcome, so the source holds that edition.
  if (walkTexts.settled) {
    const recorded = await recordImportSnapshot({
      scopedDb: ingestionDb,
      adapterKey: IMPORT_SOURCE_KEYS.SK_NSS_INDEX,
      snapshotDate: run.completedOn,
    });
    if (recorded.isErr()) {
      throw recorded.error;
    }
  }
  process.exit(0);
});
