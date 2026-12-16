import { panic } from "better-result";

import { getCaseLawIngestionDb } from "@/api/lib/case-law-ingestion-db";
import {
  isCorpusObjectInUseTx,
  reconcileCaseLawCorpusUploadIntents,
} from "@/api/lib/legal-search/case-law-corpus-upload-intents";
import {
  reportCorpusAddressHoldAges,
  settleCorpusAddressHolds,
} from "@/api/lib/legal-search/corpus-address-holds";
import type { SchedulerTask } from "@/api/lib/scheduler/types";

export const RECONCILE_CASE_LAW_CORPUS_UPLOAD_INTENTS_TASK =
  "caseLaw.reconcileCorpusUploadIntents" as const;

const CLEANUP_LIMIT = 50;

/**
 * A cleanup of one reservation can hold three objects. Twice that, so a run
 * also gets to the holds of erasures and to requests it has to send again.
 */
const SETTLE_LIMIT = 2 * 3 * CLEANUP_LIMIT;

/**
 * Remove what cancelled uploads left behind, and finish the corpus removals
 * whose delete requests can no longer land. Side by side: neither waits for
 * the other, and one that fails does not cost the other its turn. A removal
 * that does not come to its end shows in the age of the oldest hold.
 */
export const reconcileCaseLawCorpusUploadIntentsTask: SchedulerTask = async ({
  logger,
  signal,
}) => {
  if (signal.aborted) {
    panic("SchedulerAborted");
  }
  const scopedDb = getCaseLawIngestionDb();
  const [cleanup, settling] = await Promise.allSettled([
    reconcileCaseLawCorpusUploadIntents({
      limit: CLEANUP_LIMIT,
      scopedDb,
      signal,
    }),
    settleCorpusAddressHolds({
      isInUse: isCorpusObjectInUseTx,
      limit: SETTLE_LIMIT,
      scopedDb,
      signal,
    }),
  ]);
  if (cleanup.status === "fulfilled") {
    logger.info("scheduler.case_law_corpus_upload_intents_reconciled", {
      "caseLawCorpusUploadIntents.claimed": cleanup.value.claimed,
      "caseLawCorpusUploadIntents.cleaned": cleanup.value.cleaned,
    });
  }
  if (settling.status === "fulfilled") {
    const holds = settling.value;
    logger.info("scheduler.corpus_address_holds_settled", {
      "corpusAddressHolds.released": holds.released,
      "corpusAddressHolds.sentAgain": holds["sent-again"],
      "corpusAddressHolds.kept": holds.kept,
      "corpusAddressHolds.inUse": holds["in-use"],
      "corpusAddressHolds.unsent": holds.unsent,
      "corpusAddressHolds.left": holds.left,
      "corpusAddressHolds.failed": holds.failed,
    });
  }
  // After the settling, which may just have ended the oldest hold.
  const [report] = await Promise.allSettled([
    reportCorpusAddressHoldAges(scopedDb),
  ]);
  const failures = [cleanup, settling, report].flatMap((step): unknown[] =>
    step.status === "rejected" ? [step.reason] : [],
  );
  if (failures.length > 0) {
    await Promise.reject(
      new AggregateError(failures, "The corpus upload cleanup did not finish"),
    );
  }
};
