import { Result } from "better-result";
import { and, eq, ne } from "drizzle-orm";

import { mapWithConcurrency } from "@stll/concurrency";
import { sanitizeErrorForOutput } from "@stll/errors";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { caseLawDecisions, caseLawDecisionSupplements } from "@/api/db/schema";
import { wrappedErrorDetail } from "@/api/handlers/case-law/ingestion/pipeline/outcomes";
import { RawSourceRecordError } from "@/api/handlers/case-law/ingestion/pipeline/raw-payload";
import {
  absorbStandaloneSupplementRow,
  rehomeSupplementRaw,
} from "@/api/handlers/case-law/ingestion/supplement-absorption";
import type { StoredSupplement } from "@/api/handlers/case-law/ingestion/supplement-composition";
import { captureError } from "@/api/lib/analytics/capture";
import type { SafeId } from "@/api/lib/branded-types";
import { errorSystemFields } from "@/api/lib/errors/utils";
import {
  classifyCaseLawRawKey,
  RAW_KEY_OWNERSHIP,
  rawCopyTargetMismatchKey,
} from "@/api/lib/legal-search/raw-source-storage";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { logger } from "@/api/lib/observability/logger";

/** Emitted when a supplement's standalone row could not be absorbed. */
export const SUPPLEMENT_ABSORB_FAILED =
  "case_law.ingestion.supplement_absorb_failed";

type AbsorbComposedSupplementRowsOptions = {
  scopedDb: ScopedDb;
  sourceId: SafeId<"caseLawSource">;
  judgmentId: SafeId<"caseLawDecision">;
  supplements: readonly Pick<StoredSupplement, "kind" | "sourceDocumentId">[];
  /** The source observation the absorptions write as. */
  observationOrder: bigint;
  /** Test seam; production absorbs through the corpus stores. */
  absorb?: typeof absorbStandaloneSupplementRow;
};

type AbsorbComposedSupplementRowsOutcome =
  | { type: "absorbed" }
  /** Rows still standing beside the judgment; see the function comment. */
  | {
      type: "incomplete";
      sourceDocumentIds: string[];
      refusal: RawSourceRecordError | null;
    };

/**
 * Take the standalone rows of supplements this judgment now holds out of the
 * corpus. Runs after the judgment's write committed, since the withdrawal
 * reaches object storage. A row that stays standing is reported, not thrown:
 * the judgment is already right. The caller decides whether to hold its
 * cursor; either way the reconciliation reads a merged supplement whose row
 * still stands as not held, so it is listed and placed again.
 */
export const absorbComposedSupplementRows = async ({
  scopedDb,
  sourceId,
  judgmentId,
  supplements,
  observationOrder,
  absorb = absorbStandaloneSupplementRow,
}: AbsorbComposedSupplementRowsOptions): Promise<AbsorbComposedSupplementRowsOutcome> => {
  // One at a time: each absorption takes the citation graph lock.
  const standing = await mapWithConcurrency({
    items: supplements,
    limit: 1,
    operation: async ({ kind, sourceDocumentId }) => {
      // The payload moves under the judgment before the row's copy goes.
      const rehomed = await Result.tryPromise({
        try: async () =>
          await rehomeSupplementRaw({
            scopedDb,
            sourceId,
            sourceDocumentId,
            judgmentId,
          }),
        catch: (cause) => cause,
      });
      const rehomeOutcome = rehomed.andThen((value) => value);
      if (Result.isError(rehomeOutcome)) {
        const targetMismatchKey = rawCopyTargetMismatchKey(rehomeOutcome);
        if (targetMismatchKey !== null) {
          logger.warn("case_law.ingestion.source_raw_target_mismatch", {
            sourceId,
            judgmentId,
            sourceDocumentId,
            key: targetMismatchKey,
          });
          // Leave the standalone row alone if its prefix holds the intact copy;
          // otherwise absorption does not touch the intact copy and can proceed.
          const retained = await scopedDb(async (tx) => {
            const supplementKey = (
              await tx
                .select({ key: caseLawDecisionSupplements.sourceRawS3Key })
                .from(caseLawDecisionSupplements)
                .where(
                  and(
                    eq(caseLawDecisionSupplements.sourceId, sourceId),
                    eq(
                      caseLawDecisionSupplements.sourceDocumentId,
                      sourceDocumentId,
                    ),
                  ),
                )
                .limit(1)
            ).at(0)?.key;
            if (supplementKey === null || supplementKey === undefined) {
              return null;
            }
            const standaloneId = (
              await tx
                .select({ id: caseLawDecisions.id })
                .from(caseLawDecisions)
                .where(
                  and(
                    eq(caseLawDecisions.sourceId, sourceId),
                    eq(caseLawDecisions.sourceDocumentId, sourceDocumentId),
                    ne(caseLawDecisions.id, judgmentId),
                  ),
                )
                .limit(1)
            ).at(0)?.id;
            return (
              standaloneId !== undefined &&
              classifyCaseLawRawKey(supplementKey, {
                sourceId,
                documentId: standaloneId,
              }) === RAW_KEY_OWNERSHIP.OWN
            );
          });
          if (retained === null) {
            return [
              {
                sourceDocumentId,
                refusal: RawSourceRecordError.fromWrite(rehomeOutcome.error),
              },
            ];
          }
          if (retained) {
            return [];
          }
        } else {
          const safeError = sanitizeErrorForOutput(rehomeOutcome.error);
          logger.error(SUPPLEMENT_ABSORB_FAILED, {
            sourceId,
            judgmentId,
            sourceDocumentId,
            ...errorSystemFields(rehomeOutcome.error),
            "error.detail": wrappedErrorDetail(safeError),
          });
          return [
            {
              sourceDocumentId,
              refusal: RawSourceRecordError.fromWrite(rehomeOutcome.error),
            },
          ];
        }
      }
      const absorbed = await absorb({
        scopedDb,
        sourceId,
        kind,
        sourceDocumentId,
        judgmentId,
        observationOrder,
      });
      if (Result.isError(absorbed)) {
        const safeError = sanitizeErrorForOutput(absorbed.error);
        logger.error(SUPPLEMENT_ABSORB_FAILED, {
          sourceId,
          judgmentId,
          sourceDocumentId,
          ...errorSystemFields(absorbed.error),
          "error.detail": wrappedErrorDetail(safeError),
        });
        captureError(
          safeError,
          handlerErrorContext("pipeline.standing.safeError", {
            sourceId,
            step: "absorbComposedSupplementRows",
          }),
        );
        return [{ sourceDocumentId, refusal: null }];
      }
      if (absorbed.value.type === "withdraw-incomplete") {
        logger.error(SUPPLEMENT_ABSORB_FAILED, {
          sourceId,
          judgmentId,
          sourceDocumentId,
          "error.detail":
            "a corpus object still holds the standalone row's document",
        });
        return [{ sourceDocumentId, refusal: null }];
      }
      // Not a failure: a later observation already wrote the standalone row,
      // so this older absorption leaves it alone.
      if (absorbed.value.type === "superseded") {
        logger.warn(SUPPLEMENT_ABSORB_FAILED, {
          sourceId,
          judgmentId,
          sourceDocumentId,
          outcome: "superseded",
        });
        return [{ sourceDocumentId, refusal: null }];
      }
      if (absorbed.value.type === "raw-incomplete") {
        logger.error(SUPPLEMENT_ABSORB_FAILED, {
          sourceId,
          judgmentId,
          sourceDocumentId,
          ...errorSystemFields(absorbed.value.error),
          "error.detail":
            "a raw object still holds the standalone row's payload",
        });
        return [{ sourceDocumentId, refusal: null }];
      }
      return [];
    },
  });
  const incomplete = standing.flat();
  return incomplete.length === 0
    ? { type: "absorbed" }
    : {
        type: "incomplete",
        sourceDocumentIds: incomplete.map(
          ({ sourceDocumentId }) => sourceDocumentId,
        ),
        refusal:
          incomplete.find(({ refusal }) => refusal !== null)?.refusal ?? null,
      };
};
