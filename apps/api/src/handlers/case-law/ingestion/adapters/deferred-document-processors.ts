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
import { INGESTION_STOP_KIND } from "@stll/legal-atlas/ingestion-cycle";
import { Temporal } from "@stll/time";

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
  pdfBytes,
}) => {
  detached(
    async () =>
      startProjectedRetentionCheck({
        adapterKey: ADAPTER_KEYS.SK_COURTS,
        subject: {
          caseNumber: decision.caseNumber,
          language: "sk",
          url: decision.documentUrl ?? undefined,
        },
        project: async () => await projectSkCourtsDocument(pdfBytes),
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
) => Promise<DecisionDocumentOutcome>;

/**
 * Run one decision's unit, and hold its source when the publisher refuses.
 * The unit lives in `lib`, which may not import the hold's owner, so a
 * refusal leaves it as the typed error it was. Any other failure propagates.
 */
const holdingOnRefusal = async (
  { decisionId, scopedDb, signal }: Parameters<DeferredDocumentProcessor>[0],
  processDocument: () => Promise<DecisionDocumentOutcome>,
): Promise<DecisionDocumentOutcome> => {
  const processed = await Result.tryPromise({
    try: processDocument,
    catch: (error) => error,
  });
  if (processed.isOk()) {
    return processed.value;
  }
  const { error } = processed;
  if (
    signal.aborted ||
    ingestionStopKindOf(error) !== INGESTION_STOP_KIND.PUBLISHER_REFUSAL
  ) {
    throw error;
  }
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
          error,
          source,
          minimumHoldMs: undefined,
          nowMs: Temporal.Now.instant().epochMilliseconds,
          scopedDb,
        });
  if (held === undefined) {
    throw error;
  }
  return { status: "publisher-held", untilMs: held.untilMs };
};

export const DEFERRED_DOCUMENT_PROCESSORS = {
  [ADAPTER_KEYS.SK_COURTS]: async (options) =>
    await withExceptionScope(
      { type: "ingestion", adapterKey: ADAPTER_KEYS.SK_COURTS },
      async () =>
        await holdingOnRefusal(
          options,
          async () =>
            await fetchDecisionDocument({
              ...options,
              fetchDocument: skCourtsDocumentFetch,
              checkRetention: skCourtsDocumentRetention,
            }),
        ),
    ),
} as const satisfies Record<
  DeferredDocumentAdapterKey,
  DeferredDocumentProcessor
>;

/** One drain per deferred-stage adapter, in manifest order. */
export const listDeferredDocumentDrains = () =>
  DEFERRED_DOCUMENT_ADAPTER_KEYS.map((adapterKey) => ({
    adapterKey,
    processDocument: DEFERRED_DOCUMENT_PROCESSORS[adapterKey],
  }));
