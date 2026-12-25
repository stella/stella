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
 * once the bell listens (so a run that settled while the request was being
 * made is not missed), then again only when one of the runs rings it as it
 * settles. It ends as soon as no run may still answer in time, however each
 * settled: a run that failed, was cancelled or waits for later describes
 * nothing here. Every read is bounded by the deadline too: when the bound
 * runs out, the last completed read is returned.
 */
export const awaitDocumentDescriptions = async ({
  ensured,
  readRecords,
  anyUnderWay,
  entityVersionIds,
  timeoutMs,
  signal,
  now = () => performance.now(),
}: {
  ensured: EnsuredDocumentUnderstanding;
  readRecords: (
    entityVersionIds: readonly SafeId<"entityVersion">[],
  ) => Promise<DocumentDescriptionRead[]>;
  /** Whether any of these runs may still answer within `withinMs`. */
  anyUnderWay: (
    runIds: readonly SafeId<"documentProcessingRun">[],
    withinMs: number,
  ) => Promise<boolean>;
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
  /**
   * The runs, then the records, so that what a settled run recorded is read;
   * null when the deadline comes first.
   */
  const readBeforeDeadline = async () => {
    const bound = Promise.withResolvers<null>();
    const timer = setTimeout(
      () => bound.resolve(null),
      Math.max(0, deadline - now()),
    );
    const readBoth = async () => {
      const underWay = await anyUnderWay(
        ensured.pendingRunIds,
        Math.max(0, deadline - now()),
      );
      return { underWay, records: await readRecords(entityVersionIds) };
    };
    const read = await Promise.race([readBoth(), bound.promise]);
    clearTimeout(timer);
    return read;
  };
  const allReady = (records: readonly DocumentDescriptionRead[]) =>
    records.every((record) => record.description.state === "ready");
  try {
    let read = (await readBeforeDeadline()) ?? {
      underWay: true,
      records: ensured.records,
    };
    for (;;) {
      const remaining = deadline - now();
      if (
        remaining <= 0 ||
        signal.aborted ||
        !read.underWay ||
        allReady(read.records)
      ) {
        return read.records;
      }
      // Waits for a run's ring, bounded by the deadline; one read per ring.
      await listener.wait({ timeoutMs: remaining, signal });
      if (deadline - now() <= 0) {
        return read.records;
      }
      read = (await readBeforeDeadline()) ?? read;
    }
  } finally {
    listener.close();
  }
};
