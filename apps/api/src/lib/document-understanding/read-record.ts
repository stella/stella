/** Server-side read of the document understanding records of one version. */

import { panic } from "better-result";
import { and, asc, eq, sql } from "drizzle-orm";
import * as v from "valibot";

import { documentUnderstandingRecords } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { decryptContent } from "@/api/lib/content-encryption";
import { readBounded } from "@/api/lib/db/read-bounded";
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
 * The stored structure, decrypted with its organization's key; null when the
 * row has none. A structure that does not decrypt is a failure, not an
 * absence, so it propagates.
 */
const decryptStructure = async (row: {
  organizationId: SafeId<"organization">;
  structureCiphertext: Buffer | null;
  structureIv: Buffer | null;
}): Promise<unknown> => {
  if (row.structureCiphertext === null || row.structureIv === null) {
    return null;
  }
  const plaintext = await decryptContent(
    row.organizationId,
    row.structureCiphertext,
    row.structureIv,
  );
  return JSON.parse(plaintext);
};

/**
 * The records of one entity version, one per file field, read through the
 * caller's scoped transaction so row security and the workspace filter agree.
 * This is the one reader that decrypts the record's content. A decrypted
 * structure that no longer matches its schema reads as missing rather than
 * reaching a consumer.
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
  const read = await readBounded(
    tx
      .select({
        hasDescription: sql<boolean>`${documentUnderstandingRecords.descriptionCiphertext} IS NOT NULL`,
        descriptionVersion: documentUnderstandingRecords.descriptionVersion,
        hasFacts: sql<boolean>`${documentUnderstandingRecords.factsCiphertext} IS NOT NULL`,
        factsVersion: documentUnderstandingRecords.factsVersion,
        fieldId: documentUnderstandingRecords.fieldId,
        sourceFileId: documentUnderstandingRecords.sourceFileId,
        sourceSha256Hex: documentUnderstandingRecords.sourceSha256Hex,
        organizationId: documentUnderstandingRecords.organizationId,
        structureCiphertext: documentUnderstandingRecords.structureCiphertext,
        structureIv: documentUnderstandingRecords.structureIv,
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
      .orderBy(asc(documentUnderstandingRecords.fieldId)),
    // At most one row per field of the version, one field per property.
    LIMITS.propertiesCount,
  );
  const rows =
    read.type === "complete"
      ? read.rows
      : panic("A version holds more records than it has fields");
  return await Promise.all(
    rows.map(async (row): Promise<DocumentUnderstandingRecord> => {
      const parsed = v.safeParse(
        documentStructureSchema,
        await decryptStructure(row),
      );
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
    }),
  );
};
