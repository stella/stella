/**
 * The one server entry point for the model-built layers of document
 * understanding records: it reads what the records hold for the requested
 * versions and requests what is missing, for the member who asks. The
 * description is the only such layer so far.
 */
import type { SafeId } from "@/api/lib/branded-types";
import { descriptionRunBell } from "@/api/lib/document-understanding/description-bell";
import type { DocumentDescriptionRead } from "@/api/lib/document-understanding/read-record";
import type { DescriptionRunRequest } from "@/api/lib/document-understanding/request-description";

type EnsuredLayer = "description";

export type EnsuredDocumentUnderstanding = {
  /** The records of the requested versions, as read. */
  records: DocumentDescriptionRead[];
  /** The description runs requested or already under way for them. */
  pendingRunIds: SafeId<"documentProcessingRun">[];
};

/**
 * Read the records of `entityVersionIds` and request a description of every
 * file whose description is missing or stale, as `member`. A version with no
 * record (not processed yet, or no file) has nothing to describe and is
 * absent from `records`.
 */
export const ensureDocumentUnderstanding = async ({
  entityVersionIds,
  layers,
  member,
  readRecords,
  requestRuns,
}: {
  entityVersionIds: readonly SafeId<"entityVersion">[];
  layers: readonly EnsuredLayer[];
  member: { userId: SafeId<"user">; organizationId: SafeId<"organization"> };
  /** The member's own scoped read of the records. */
  readRecords: (
    entityVersionIds: readonly SafeId<"entityVersion">[],
  ) => Promise<DocumentDescriptionRead[]>;
  requestRuns: (
    requests: readonly DescriptionRunRequest[],
  ) => Promise<SafeId<"documentProcessingRun">[]>;
}): Promise<EnsuredDocumentUnderstanding> => {
  const records = await readRecords(entityVersionIds);
  if (!layers.includes("description")) {
    return { records, pendingRunIds: [] };
  }
  const missing = records.filter(
    (record) => record.description.state !== "ready",
  );
  const pendingRunIds = await requestRuns(
    missing.map((record) => ({
      entityId: record.entityId,
      entityVersionId: record.entityVersionId,
      fieldId: record.fieldId,
      organizationId: member.organizationId,
      requestedBy: member.userId,
      sourceFileId: record.sourceFileId,
      sourceSha256Hex: record.sourceSha256Hex,
      workspaceId: record.workspaceId,
    })),
  );
  return { records, pendingRunIds };
};

/**
 * Wait for requested descriptions, at most `timeoutMs`: the records are read
 * again only when one of the runs rings the description bell as it settles,
 * and once more when the bound runs out. Returns the last read.
 */
export const awaitDocumentDescriptions = async ({
  ensured,
  readRecords,
  entityVersionIds,
  timeoutMs,
  signal,
  now = () => performance.now(),
}: {
  ensured: EnsuredDocumentUnderstanding;
  readRecords: (
    entityVersionIds: readonly SafeId<"entityVersion">[],
  ) => Promise<DocumentDescriptionRead[]>;
  entityVersionIds: readonly SafeId<"entityVersion">[];
  timeoutMs: number;
  signal: AbortSignal;
  now?: () => number;
}): Promise<DocumentDescriptionRead[]> => {
  if (ensured.pendingRunIds.length === 0) {
    return ensured.records;
  }
  const listener = descriptionRunBell().listen(ensured.pendingRunIds);
  const deadline = now() + timeoutMs;
  try {
    let records = ensured.records;
    for (;;) {
      const remaining = deadline - now();
      if (
        remaining <= 0 ||
        signal.aborted ||
        records.every((record) => record.description.state === "ready")
      ) {
        return records;
      }
      // db-await-in-loop: waits for a run's ring, bounded by the deadline
      await listener.wait({ timeoutMs: remaining, signal });
      // db-await-in-loop: one read per ring, and one when the bound runs out
      records = await readRecords(entityVersionIds);
    }
  } finally {
    listener.close();
  }
};
