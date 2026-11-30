/** Server-side read of the document understanding records of one version. */

import { and, asc, eq, sql } from "drizzle-orm";
import * as v from "valibot";

import { documentUnderstandingRecords } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  documentStructureSchema,
  documentUnderstandingLayerState,
} from "@/api/lib/document-understanding/layers";
import type {
  DocumentStructure,
  DocumentStructureSource,
  DocumentUnderstandingLayerState,
} from "@/api/lib/document-understanding/layers";
import { LIMITS } from "@/api/lib/limits";

export type DocumentUnderstandingRecord = {
  fieldId: SafeId<"field">;
  sourceFileId: string;
  sourceSha256Hex: string;
  structure:
    | {
        state: Exclude<DocumentUnderstandingLayerState, "missing">;
        version: number;
        source: DocumentStructureSource;
        builtAt: Date;
        content: DocumentStructure;
      }
    | { state: "missing" };
  description: { state: DocumentUnderstandingLayerState };
  facts: { state: DocumentUnderstandingLayerState };
};

/**
 * The records of one entity version, one per file field, read through the
 * caller's scoped transaction so row security and the workspace filter agree.
 * A stored structure that no longer matches its schema reads as missing
 * rather than reaching a consumer.
 */
export const readDocumentUnderstandingRecords = async ({
  entityVersionId,
  tx,
  workspaceId,
}: {
  entityVersionId: SafeId<"entityVersion">;
  tx: Pick<Transaction, "select">;
  workspaceId: SafeId<"workspace">;
}): Promise<DocumentUnderstandingRecord[]> => {
  const rows = await tx
    .select({
      hasDescription: sql<boolean>`${documentUnderstandingRecords.description} IS NOT NULL`,
      descriptionVersion: documentUnderstandingRecords.descriptionVersion,
      hasFacts: sql<boolean>`${documentUnderstandingRecords.facts} IS NOT NULL`,
      factsVersion: documentUnderstandingRecords.factsVersion,
      fieldId: documentUnderstandingRecords.fieldId,
      sourceFileId: documentUnderstandingRecords.sourceFileId,
      sourceSha256Hex: documentUnderstandingRecords.sourceSha256Hex,
      structure: documentUnderstandingRecords.structure,
      structureBuiltAt: documentUnderstandingRecords.structureBuiltAt,
      structureSource: documentUnderstandingRecords.structureSource,
      structureVersion: documentUnderstandingRecords.structureVersion,
    })
    .from(documentUnderstandingRecords)
    .where(
      and(
        eq(documentUnderstandingRecords.workspaceId, workspaceId),
        eq(documentUnderstandingRecords.entityVersionId, entityVersionId),
      ),
    )
    .orderBy(asc(documentUnderstandingRecords.fieldId))
    // At most one row per field of the version, one field per property.
    .limit(LIMITS.propertiesCount);
  return rows.map((row): DocumentUnderstandingRecord => {
    const parsed = v.safeParse(documentStructureSchema, row.structure);
    const state = documentUnderstandingLayerState("structure", {
      hasContent: parsed.success,
      version: row.structureVersion,
    });
    const structure: DocumentUnderstandingRecord["structure"] =
      state !== "missing" &&
      parsed.success &&
      row.structureVersion !== null &&
      row.structureSource !== null &&
      row.structureBuiltAt !== null
        ? {
            state,
            version: row.structureVersion,
            source: row.structureSource,
            builtAt: row.structureBuiltAt,
            content: parsed.output,
          }
        : { state: "missing" };
    return {
      fieldId: row.fieldId,
      sourceFileId: row.sourceFileId,
      sourceSha256Hex: row.sourceSha256Hex,
      structure,
      description: {
        state: documentUnderstandingLayerState("description", {
          hasContent: row.hasDescription,
          version: row.descriptionVersion,
        }),
      },
      facts: {
        state: documentUnderstandingLayerState("facts", {
          hasContent: row.hasFacts,
          version: row.factsVersion,
        }),
      },
    };
  });
};
