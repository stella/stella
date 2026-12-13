/**
 * The structure census: finds current file fields whose understanding record
 * has no structure at the current builder version and requests a `structure`
 * processing run for each. It reads no file and calls no external service;
 * the run does that work, one file at a time, under the processing queue's
 * own limits. A file whose parsing already failed for good is requested too:
 * its run records it as unreadable without opening it.
 *
 * A field is left alone when:
 * - its record already holds a structure at the current builder version for
 *   the field's current bytes (nothing to build, nothing to read);
 * - a `structure` run for the same source and builder version exists in any
 *   state (it is the one request; a census never asks twice);
 * - its native extraction is still queued, running or due to retry (that run
 *   records the structure itself).
 */

import { and, asc, eq, gt, lt, notExists, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";

import {
  documentProcessingRuns,
  documentUnderstandingRecords,
  entities,
  entityVersions,
  fields,
  workspaces,
} from "@/api/db/schema";
import type { RootDatabase } from "@/api/db/types";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { DOCUMENT_STRUCTURE_VERSION } from "@/api/lib/document-understanding/layers";
import {
  brandPersistedFieldId,
  brandPersistedOrganizationId,
} from "@/api/lib/safe-id-boundaries";

const earlierFileFields = alias(fields, "structure_census_earlier_fields");

export type StructureCensusPage = {
  /** The last field this page read; null once a page reads nothing. */
  nextCursor: SafeId<"field"> | null;
  scanned: number;
  runIds: SafeId<"documentProcessingRun">[];
};

type CensusDatabase = Pick<RootDatabase, "insert" | "select">;

/**
 * One page of the census, in field id order after `afterFieldId`, never below
 * `floorFieldId` when one is given. Versions created after `settledBefore`
 * are left to the upload path, which is still processing them.
 */
export const censusDocumentStructurePage = async ({
  afterFieldId,
  db,
  floorFieldId = null,
  settledBefore,
  size,
  workspaceId = null,
}: {
  afterFieldId: SafeId<"field"> | null;
  db: CensusDatabase;
  floorFieldId?: SafeId<"field"> | null;
  settledBefore: Date;
  size: number;
  /** One matter's census; every matter's when null. */
  workspaceId?: SafeId<"workspace"> | null;
}): Promise<StructureCensusPage> => {
  const sourceFileId = sql`(${fields.content}->>'id')`;
  const sourceSha256Hex = sql`(${fields.content}->>'sha256Hex')`;
  const page = await db
    .select({
      content: fields.content,
      entityId: entities.id,
      entityVersionId: entityVersions.id,
      fieldId: fields.id,
      organizationId: workspaces.organizationId,
      workspaceId: workspaces.id,
      hasCurrentStructure: sql<boolean>`EXISTS (
        SELECT 1 FROM ${documentUnderstandingRecords}
        WHERE ${documentUnderstandingRecords.organizationId} = ${workspaces.organizationId}
          AND ${documentUnderstandingRecords.entityVersionId} = ${entityVersions.id}
          AND ${documentUnderstandingRecords.fieldId} = ${fields.id}
          AND ${documentUnderstandingRecords.sourceSha256Hex} = ${sourceSha256Hex}
          AND ${documentUnderstandingRecords.structureVersion} = ${DOCUMENT_STRUCTURE_VERSION}
      )`,
      hasStructureRun: sql<boolean>`EXISTS (
        SELECT 1 FROM ${documentProcessingRuns}
        WHERE ${documentProcessingRuns.organizationId} = ${workspaces.organizationId}
          AND ${documentProcessingRuns.kind} = 'structure'
          AND ${documentProcessingRuns.entityVersionId} = ${entityVersions.id}
          AND ${documentProcessingRuns.fieldId} = ${fields.id}
          AND ${documentProcessingRuns.sourceFileId}::text = ${sourceFileId}
          AND ${documentProcessingRuns.sourceSha256Hex} = ${sourceSha256Hex}
          AND ${documentProcessingRuns.processorVersion} = ${DOCUMENT_STRUCTURE_VERSION}
      )`,
      nativeInFlight: sql<boolean>`EXISTS (
        SELECT 1 FROM ${documentProcessingRuns}
        WHERE ${documentProcessingRuns.organizationId} = ${workspaces.organizationId}
          AND ${documentProcessingRuns.kind} = 'native-extraction'
          AND ${documentProcessingRuns.entityVersionId} = ${entityVersions.id}
          AND ${documentProcessingRuns.fieldId} = ${fields.id}
          AND ${documentProcessingRuns.sourceFileId}::text = ${sourceFileId}
          AND ${documentProcessingRuns.sourceSha256Hex} = ${sourceSha256Hex}
          AND (
            ${documentProcessingRuns.status} IN ('queued', 'running')
            OR (
              ${documentProcessingRuns.status} = 'failed'
              AND ${documentProcessingRuns.nextAttemptAt} IS NOT NULL
            )
          )
      )`,
    })
    .from(fields)
    .innerJoin(
      entityVersions,
      and(
        eq(entityVersions.id, fields.entityVersionId),
        eq(entityVersions.workspaceId, fields.workspaceId),
      ),
    )
    .innerJoin(
      entities,
      and(
        eq(entities.currentVersionId, entityVersions.id),
        eq(entities.id, entityVersions.entityId),
        eq(entities.workspaceId, fields.workspaceId),
        eq(entities.readOnly, false),
      ),
    )
    .innerJoin(workspaces, eq(workspaces.id, fields.workspaceId))
    .where(
      and(
        afterFieldId === null ? undefined : gt(fields.id, afterFieldId),
        floorFieldId === null ? undefined : gt(fields.id, floorFieldId),
        workspaceId === null ? undefined : eq(fields.workspaceId, workspaceId),
        sql`${entityVersions.deletedAt} IS NULL`,
        // The cutoff comes from the caller's clock, never from a stored value.
        sql`${entityVersions.createdAt} < ${settledBefore}::timestamptz`,
        eq(workspaces.status, WORKSPACE_STATUS.active),
        sql`${fields.content}->>'type' = 'file'`,
        // The first file field of the version: the one processing reads.
        notExists(
          db
            .select({ id: earlierFileFields.id })
            .from(earlierFileFields)
            .where(
              and(
                eq(earlierFileFields.workspaceId, fields.workspaceId),
                eq(earlierFileFields.entityVersionId, fields.entityVersionId),
                lt(earlierFileFields.id, fields.id),
                sql`${earlierFileFields.content}->>'type' = 'file'`,
              ),
            ),
        ),
      ),
    )
    .orderBy(asc(fields.id))
    .limit(size);

  const requests = page.flatMap((row) =>
    row.content.type === "file" &&
    !row.hasCurrentStructure &&
    !row.hasStructureRun &&
    !row.nativeInFlight
      ? [
          {
            id: createSafeId<"documentProcessingRun">(),
            entityId: row.entityId,
            entityVersionId: row.entityVersionId,
            fieldId: row.fieldId,
            kind: "structure" as const,
            organizationId: brandPersistedOrganizationId(row.organizationId),
            processorVersion: DOCUMENT_STRUCTURE_VERSION,
            requestSource: "repair" as const,
            sourceFileId: row.content.id,
            sourceSha256Hex: row.content.sha256Hex,
            workspaceId: row.workspaceId,
          },
        ]
      : [],
  );
  // audit: skip - worker bookkeeping; the structure it requests records no member action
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
    nextCursor: page.at(-1)?.fieldId ?? null,
    scanned: page.length,
    runIds: inserted.map(({ id }) => id),
  };
};

/**
 * The smallest UUIDv7 minted at `instant`: field ids are UUIDv7, so a field
 * id above it was created after `instant`.
 */
export const uuidV7Floor = (instant: Date): SafeId<"field"> => {
  const hex = Math.max(0, Math.trunc(instant.getTime()))
    .toString(16)
    .padStart(12, "0");
  return brandPersistedFieldId(
    `${hex.slice(0, 8)}-${hex.slice(8, 12)}-7000-8000-000000000000`,
  );
};
