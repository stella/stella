/**
 * The description census: in matters active for document understanding,
 * finds the records of current file versions that hold a current structure
 * but no current description, and requests a `description` run for each,
 * with no acting member (the AI action owner then answers from the cloud).
 *
 * A record is left alone once a description run exists for its source at the
 * current description version, in any state: the census never asks twice for
 * the same bytes and prompt version, so a pass that resumes never re-walks a
 * version it already requested.
 *
 * A record whose text is still being read (its native extraction or OCR has
 * not settled) waits: a scanned PDF holds a structure and no text until OCR
 * finishes, and a description taken before then would describe it as
 * unread. The completion of that reading asks for the description.
 */
import { and, asc, eq, gt, notExists, sql } from "drizzle-orm";

import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";

import {
  documentProcessingRuns,
  documentUnderstandingRecords,
  entities,
  workspaces,
} from "@/api/db/schema";
import type { RootDatabase } from "@/api/db/types";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { isActiveMatterForUnderstanding } from "@/api/lib/document-understanding/active-matter";
import {
  DOCUMENT_DESCRIPTION_VERSION,
  DOCUMENT_STRUCTURE_VERSION,
} from "@/api/lib/document-understanding/layers";
import { unfinishedTextReadingRuns } from "@/api/lib/document-understanding/text-reading";

const records = documentUnderstandingRecords;

export type DescriptionCensusPage = {
  /** The last record this page read; null once a page reads nothing. */
  nextCursor: SafeId<"documentUnderstandingRecord"> | null;
  scanned: number;
  runIds: SafeId<"documentProcessingRun">[];
};

/**
 * One page of the census in record id order after `afterRecordId`, limited
 * to one matter or one entity version when given.
 */
export const censusDocumentDescriptionPage = async ({
  afterRecordId,
  db,
  entityVersionId = null,
  size,
  workspaceId = null,
}: {
  afterRecordId: SafeId<"documentUnderstandingRecord"> | null;
  db: Pick<RootDatabase, "insert" | "select">;
  entityVersionId?: SafeId<"entityVersion"> | null;
  size: number;
  workspaceId?: SafeId<"workspace"> | null;
}): Promise<DescriptionCensusPage> => {
  const page = await db
    .select({
      entityId: records.entityId,
      entityVersionId: records.entityVersionId,
      fieldId: records.fieldId,
      id: records.id,
      organizationId: records.organizationId,
      sourceFileId: records.sourceFileId,
      sourceSha256Hex: records.sourceSha256Hex,
      workspaceId: records.workspaceId,
    })
    .from(records)
    .innerJoin(
      entities,
      and(
        eq(entities.id, records.entityId),
        eq(entities.workspaceId, records.workspaceId),
        eq(entities.currentVersionId, records.entityVersionId),
        eq(entities.readOnly, false),
      ),
    )
    .innerJoin(
      workspaces,
      and(
        eq(workspaces.id, records.workspaceId),
        eq(workspaces.organizationId, records.organizationId),
        eq(workspaces.status, WORKSPACE_STATUS.active),
      ),
    )
    .where(
      and(
        afterRecordId === null ? undefined : gt(records.id, afterRecordId),
        workspaceId === null ? undefined : eq(records.workspaceId, workspaceId),
        entityVersionId === null
          ? undefined
          : eq(records.entityVersionId, entityVersionId),
        isActiveMatterForUnderstanding(db, records.workspaceId),
        eq(records.structureVersion, DOCUMENT_STRUCTURE_VERSION),
        sql`(${records.descriptionVersion} IS NULL OR ${records.descriptionVersion} < ${DOCUMENT_DESCRIPTION_VERSION})`,
        notExists(
          db
            .select({ id: documentProcessingRuns.id })
            .from(documentProcessingRuns)
            .where(
              and(
                eq(
                  documentProcessingRuns.organizationId,
                  records.organizationId,
                ),
                eq(documentProcessingRuns.kind, "description"),
                eq(
                  documentProcessingRuns.entityVersionId,
                  records.entityVersionId,
                ),
                eq(documentProcessingRuns.fieldId, records.fieldId),
                eq(documentProcessingRuns.sourceFileId, records.sourceFileId),
                eq(
                  documentProcessingRuns.sourceSha256Hex,
                  records.sourceSha256Hex,
                ),
                eq(
                  documentProcessingRuns.processorVersion,
                  DOCUMENT_DESCRIPTION_VERSION,
                ),
              ),
            ),
        ),
        notExists(
          db
            .select({ id: documentProcessingRuns.id })
            .from(documentProcessingRuns)
            .where(
              unfinishedTextReadingRuns({
                entityVersionId: records.entityVersionId,
                fieldId: records.fieldId,
                organizationId: records.organizationId,
                sourceFileId: records.sourceFileId,
                sourceSha256Hex: records.sourceSha256Hex,
              }),
            ),
        ),
      ),
    )
    .orderBy(asc(records.id))
    .limit(size);

  const requests = page.map((row) => ({
    id: createSafeId<"documentProcessingRun">(),
    entityId: row.entityId,
    entityVersionId: row.entityVersionId,
    fieldId: row.fieldId,
    kind: "description" as const,
    organizationId: row.organizationId,
    processorVersion: DOCUMENT_DESCRIPTION_VERSION,
    requestSource: "repair" as const,
    requestedBy: null,
    sourceFileId: row.sourceFileId,
    sourceSha256Hex: row.sourceSha256Hex,
    workspaceId: row.workspaceId,
  }));
  // audit: skip - worker bookkeeping; a prefetched description records no member action
  const inserted =
    requests.length === 0
      ? []
      : await db
          .insert(documentProcessingRuns)
          .values(requests)
          .onConflictDoNothing({
            target: [
              documentProcessingRuns.organizationId,
              documentProcessingRuns.kind,
              documentProcessingRuns.entityVersionId,
              documentProcessingRuns.fieldId,
              documentProcessingRuns.sourceFileId,
              documentProcessingRuns.sourceSha256Hex,
              documentProcessingRuns.processorVersion,
            ],
          })
          .returning({ id: documentProcessingRuns.id });
  return {
    nextCursor: page.at(-1)?.id ?? null,
    scanned: page.length,
    runIds: inserted.map(({ id }) => id),
  };
};
