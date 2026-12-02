/**
 * Request the description of processed files for a member: one `description`
 * processing run per file and description version. A run that already ended
 * without a description it was asked for is queued again for the member who
 * asks now; one still queued or running is waited on as it is.
 */
import { and, eq, inArray } from "drizzle-orm";

import { documentProcessingRuns } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { transition } from "@/api/lib/db/transitions";
import { DOCUMENT_PROCESSING_RETRY_TRANSITIONS } from "@/api/lib/document-processing-retry";
import { DOCUMENT_DESCRIPTION_VERSION } from "@/api/lib/document-understanding/layers";

export type DescriptionRunRequest = {
  entityId: SafeId<"entity">;
  entityVersionId: SafeId<"entityVersion">;
  fieldId: SafeId<"field">;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  sourceFileId: string;
  sourceSha256Hex: string;
  requestedBy: SafeId<"user">;
};

const DESCRIPTION_SOURCE_TARGET = [
  documentProcessingRuns.organizationId,
  documentProcessingRuns.kind,
  documentProcessingRuns.entityVersionId,
  documentProcessingRuns.fieldId,
  documentProcessingRuns.sourceFileId,
  documentProcessingRuns.sourceSha256Hex,
  documentProcessingRuns.processorVersion,
];

const sourceKey = (run: {
  entityVersionId: string;
  fieldId: string;
  sourceSha256Hex: string;
}) => `${run.entityVersionId}:${run.fieldId}:${run.sourceSha256Hex}`;

export type RequestedDescriptionRuns = {
  /** Every run that will describe a requested file, new or not. */
  runIds: SafeId<"documentProcessingRun">[];
  /** The runs inserted or queued again, to hand to the processing queue. */
  queuedRunIds: SafeId<"documentProcessingRun">[];
};

export const requestDocumentDescriptionRuns = async ({
  requests,
  tx,
}: {
  requests: readonly DescriptionRunRequest[];
  tx: Transaction;
}): Promise<RequestedDescriptionRuns> => {
  const [first] = requests;
  if (first === undefined) {
    return { runIds: [], queuedRunIds: [] };
  }
  // audit: skip - worker bookkeeping; the member's own request is audited by its caller
  const inserted = await tx
    .insert(documentProcessingRuns)
    .values(
      requests.map((request) => ({
        ...request,
        id: createSafeId<"documentProcessingRun">(),
        kind: "description" as const,
        // Scheduled now: if handing the run to its queue fails after this
        // commits, the delivery phase hands it over again.
        nextAttemptAt: new Date(),
        processorVersion: DOCUMENT_DESCRIPTION_VERSION,
        requestSource: "manual" as const,
      })),
    )
    .onConflictDoNothing({ target: DESCRIPTION_SOURCE_TARGET })
    .returning({ id: documentProcessingRuns.id });
  const requested = new Map(
    requests.map((request) => [sourceKey(request), request]),
  );
  const existing = (
    await tx
      .select({
        id: documentProcessingRuns.id,
        entityVersionId: documentProcessingRuns.entityVersionId,
        fieldId: documentProcessingRuns.fieldId,
        sourceSha256Hex: documentProcessingRuns.sourceSha256Hex,
        status: documentProcessingRuns.status,
      })
      .from(documentProcessingRuns)
      .where(
        and(
          eq(documentProcessingRuns.organizationId, first.organizationId),
          eq(documentProcessingRuns.kind, "description"),
          eq(
            documentProcessingRuns.processorVersion,
            DOCUMENT_DESCRIPTION_VERSION,
          ),
          inArray(
            documentProcessingRuns.entityVersionId,
            requests.map((request) => request.entityVersionId),
          ),
        ),
      )
  ).filter((run) => requested.has(sourceKey(run)));
  const insertedIds = new Set(inserted.map(({ id }) => id));
  const requeued: SafeId<"documentProcessingRun">[] = [];
  for (const run of existing) {
    if (
      insertedIds.has(run.id) ||
      run.status === "queued" ||
      run.status === "running"
    ) {
      continue;
    }
    // db-await-in-loop: one transition per ended run, at most one per file asked for
    const changed = await transition({
      tx,
      spec: DOCUMENT_PROCESSING_RETRY_TRANSITIONS,
      id: run.id,
      options: {
        from: ["failed", "succeeded", "cancelled"],
        to: "queued",
        set: {
          attemptCount: 0,
          claimedAt: null,
          claimedBy: null,
          errorAt: null,
          errorCode: null,
          errorMessage: null,
          finishedAt: null,
          nextAttemptAt: new Date(),
          nextDeliveryAt: null,
          requestedBy: requested.get(sourceKey(run))?.requestedBy ?? null,
          startedAt: null,
          updatedAt: new Date(),
        },
      },
      // Worker bookkeeping; the member's own request is audited by its caller.
      recordTransitionAuditEvent: async () => await Promise.resolve(),
    });
    if (changed.type === "transitioned") {
      requeued.push(run.id);
    }
  }
  return {
    runIds: existing.map(({ id }) => id),
    queuedRunIds: [...insertedIds, ...requeued],
  };
};
