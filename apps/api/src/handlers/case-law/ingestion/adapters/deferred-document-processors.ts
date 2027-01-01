// parser-output-unchanged: The drain coordinates refused downloads and leaves served documents unchanged.
/**
 * Complete document processors for adapters whose manifests declare a
 * `deferred` document stage. Each owns validation, parsing, telemetry,
 * persistence and the publisher hold for the drain.
 */

import { Result } from "better-result";
import { eq } from "drizzle-orm";

import { ingestionStopKindOf } from "@stll/case-law-ingestion-core/adapter-fetch-error";
import {
  DEFERRED_DOCUMENT_ADAPTER_KEYS,
  type DeferredDocumentAdapterKey,
} from "@stll/case-law-ingestion-core/adapter-manifest";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import { createDocumentReadSequence } from "@stll/case-law-ingestion-core/publisher-page";
import { INGESTION_STOP_KIND } from "@stll/legal-atlas/ingestion-cycle";

import { caseLawDecisions, caseLawSources } from "@/api/db/schema";
import { skCourtsDocumentFetch } from "@/api/handlers/case-law/ingestion/adapters/sk-courts";
import { extendPublisherRefusalHold } from "@/api/handlers/case-law/ingestion/publisher-refusal-hold";
import { startProjectedRetentionCheck } from "@/api/handlers/case-law/ingestion/retention/retention-check";
import { projectSkCourtsDocument } from "@/api/handlers/case-law/ingestion/retention/sources/sk-courts-document";
import { detached } from "@/api/lib/analytics/capture";
import {
  type DecisionDocumentOutcome,
  fetchDecisionDocument,
  type FetchDecisionDocumentOptions,
  type SkDocumentRetentionCheck,
} from "@/api/lib/legal-search/sk-document-backfill";
import { withExceptionScope } from "@/api/lib/observability/exception-scope";

/**
 * The drain stores Slovak documents outside the pipeline, so it starts the
 * pipeline's retention check itself, against the PDF it downloaded, and
 * goes on without waiting for it.
 */
const skCourtsDocumentRetention: SkDocumentRetentionCheck = ({
  blocks,
  decision,
  omittedLines,
  pdfBytes,
}) => {
  // loss-ok: the check only reports; the stored document stays as it is and is
  // checked again when it is next stored
  detached(
    async () =>
      startProjectedRetentionCheck({
        adapterKey: ADAPTER_KEYS.SK_COURTS,
        subject: {
          caseNumber: decision.caseNumber,
          language: "sk",
          url: decision.documentUrl ?? undefined,
        },
        project: async () =>
          await projectSkCourtsDocument(pdfBytes, {
            omittedLines,
            decision,
          }),
        blocks,
      }),
    "case-law.sk-document-retention-check",
  );
};

type DeferredDocumentProcessor = (
  options: Omit<
    FetchDecisionDocumentOptions,
    "fetchDocument" | "checkRetention"
  >,
) => Promise<Result<DecisionDocumentOutcome, unknown>>;

/**
 * Run one decision's unit, and hold its source when the publisher refuses.
 * The unit lives in `lib`, which may not import the hold's owner, so it
 * returns the refusal as its outcome. A refusal the hold does not cover stays
 * that outcome, for the drain to back off on; a failure is the error.
 */
const holdingOnRefusal = async (
  { decisionId, scopedDb, signal }: Parameters<DeferredDocumentProcessor>[0],
  processDocument: () => Promise<DecisionDocumentOutcome>,
): Promise<Result<DecisionDocumentOutcome, unknown>> => {
  const processed = await Result.tryPromise({
    try: processDocument,
    catch: (error) => error,
  });
  const refused = processed.match({
    ok: (outcome) => outcome,
    err: (error) =>
      error instanceof Error
        ? ({ status: "publisher-refused", refusal: error } as const)
        : undefined,
  });
  // A refusal of this document alone (401, 403, 451) holds nothing.
  if (
    refused?.status !== "publisher-refused" ||
    ingestionStopKindOf(refused.refusal) !==
      INGESTION_STOP_KIND.PUBLISHER_REFUSAL ||
    signal.aborted
  ) {
    return processed;
  }
  return await Result.tryPromise({
    try: async (): Promise<DecisionDocumentOutcome> => {
      const source = await scopedDb(async (tx) =>
        (
          await tx
            .select({
              id: caseLawSources.id,
              adapterKey: caseLawSources.adapterKey,
            })
            .from(caseLawDecisions)
            .innerJoin(
              caseLawSources,
              eq(caseLawSources.id, caseLawDecisions.sourceId),
            )
            .where(eq(caseLawDecisions.id, decisionId))
            .limit(1)
        ).at(0),
      );
      const held =
        source === undefined
          ? undefined
          : await extendPublisherRefusalHold({
              error: refused.refusal,
              source,
              minimumHoldMs: undefined,
              scopedDb,
            });
      return held === undefined
        ? refused
        : { status: "publisher-held", untilMs: held.untilMs };
    },
    catch: (error) => error,
  });
};

export const DEFERRED_DOCUMENT_PROCESSORS = {
  [ADAPTER_KEYS.SK_COURTS]: () => {
    let readDocument = createDocumentReadSequence(ADAPTER_KEYS.SK_COURTS);
    return async (options) => {
      const result = await withExceptionScope(
        { type: "ingestion", adapterKey: ADAPTER_KEYS.SK_COURTS },
        async () =>
          await holdingOnRefusal(
            options,
            async () =>
              await readDocument(
                async () =>
                  await fetchDecisionDocument({
                    ...options,
                    fetchDocument: skCourtsDocumentFetch,
                    checkRetention: skCourtsDocumentRetention,
                  }),
                {
                  accepted: (outcome) => outcome.status === "filled",
                },
              ),
          ),
      );
      // The drain outlives each hold. The next download is admitted only after the stored deadline.
      if (result.isOk() && result.value.status === "publisher-held") {
        readDocument = createDocumentReadSequence(ADAPTER_KEYS.SK_COURTS);
      }
      return result;
    };
  },
} as const satisfies Record<
  DeferredDocumentAdapterKey,
  () => DeferredDocumentProcessor
>;

/** One drain per deferred-stage adapter, in manifest order. */
export const listDeferredDocumentDrains = () =>
  DEFERRED_DOCUMENT_ADAPTER_KEYS.map((adapterKey) => ({
    adapterKey,
    createProcessor: DEFERRED_DOCUMENT_PROCESSORS[adapterKey],
  }));
