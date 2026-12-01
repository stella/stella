/** The one writer of a document understanding record's structure layer. */

import { TaggedError } from "better-result";
import { and, eq, sql, type SQLWrapper } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";

import { documentUnderstandingRecords, fields } from "@/api/db/schema";
import type { RootDatabase } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { encryptContent } from "@/api/lib/content-encryption";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import { lockForWrite } from "@/api/lib/db/lock-for-write";
import { DOCUMENT_STRUCTURE_VERSION } from "@/api/lib/document-understanding/layers";
import type {
  DocumentStructure,
  DocumentStructureSource,
} from "@/api/lib/document-understanding/layers";

export type DocumentStructureTarget = {
  entityId: SafeId<"entity">;
  entityVersionId: SafeId<"entityVersion">;
  fieldId: SafeId<"field">;
  organizationId: SafeId<"organization">;
  sourceFileId: string;
  sourceSha256Hex: string;
  workspaceId: SafeId<"workspace">;
};

/** A run reached completion without recording its file's structure. */
export class DocumentStructureMissingError extends TaggedError(
  "DocumentStructureMissingError",
)<{
  message: string;
  runId: SafeId<"documentProcessingRun">;
}> {}

const table = documentUnderstandingRecords;

/** How much a reading saw: OCR read what a native reading could not. */
const sourceRank = (source: SQLWrapper) =>
  sql`CASE ${source} WHEN 'ocr' THEN 2 WHEN 'native' THEN 1 ELSE 0 END`;

/** Keep a later layer only while it describes the same source bytes. */
const keepForSameSource = (column: AnyPgColumn) =>
  sql`CASE WHEN ${table.sourceSha256Hex} = excluded.source_sha256_hex THEN ${column} ELSE NULL END`;

/**
 * Store the structure layer of one file of one entity version. A replay
 * converges on the same row. A reading is never replaced by one that saw
 * less of the same source at the same builder version (none < native < OCR):
 * the native reading of a scanned PDF saw no text, and a file recorded as
 * unprocessed may have been read since. New source bytes clear the later
 * layers, which described the old ones.
 *
 * Returns false when the workspace or organization is gone, or when the
 * field does not hold those bytes in that version.
 */
export const recordDocumentStructure = async (
  db: Pick<RootDatabase, "transaction">,
  {
    source,
    structure,
    target,
  }: {
    source: DocumentStructureSource;
    structure: DocumentStructure;
    target: DocumentStructureTarget;
  },
): Promise<boolean> => {
  // The structure names headings and sheets: document content, encrypted
  // with the organization's key like the extracted text, before the
  // transaction opens.
  const sealed = await encryptContent(
    target.organizationId,
    JSON.stringify(structure),
  );
  return await withAggregateTransaction(db, async (tx) => {
    const parents = await lockForWrite(tx, {
      organizationIds: [target.organizationId],
      workspaceIds: [target.workspaceId],
    });
    if (
      !parents.organizationIds.has(target.organizationId) ||
      !parents.workspaceIds.has(target.workspaceId)
    ) {
      return false;
    }
    const sourceField = await tx
      .select({ id: fields.id })
      .from(fields)
      .where(
        and(
          eq(fields.id, target.fieldId),
          eq(fields.workspaceId, target.workspaceId),
          eq(fields.entityVersionId, target.entityVersionId),
          sql`${fields.content}->>'type' = 'file'`,
          sql`${fields.content}->>'id' = ${target.sourceFileId}`,
          sql`${fields.content}->>'sha256Hex' = ${target.sourceSha256Hex}`,
        ),
      )
      .limit(1);
    if (!sourceField.at(0)) {
      return false;
    }
    const builtAt = new Date();
    // audit: skip - derived from a file the audited upload already stored
    await tx
      .insert(table)
      .values({
        ...target,
        structureBuiltAt: builtAt,
        structureCiphertext: sealed.ciphertext,
        structureIv: sealed.iv,
        structureSource: source,
        structureVersion: DOCUMENT_STRUCTURE_VERSION,
      })
      .onConflictDoUpdate({
        target: [table.organizationId, table.entityVersionId, table.fieldId],
        set: {
          descriptionBuiltAt: keepForSameSource(table.descriptionBuiltAt),
          descriptionCiphertext: keepForSameSource(table.descriptionCiphertext),
          descriptionIv: keepForSameSource(table.descriptionIv),
          descriptionVersion: keepForSameSource(table.descriptionVersion),
          factsBuiltAt: keepForSameSource(table.factsBuiltAt),
          factsCiphertext: keepForSameSource(table.factsCiphertext),
          factsIv: keepForSameSource(table.factsIv),
          factsVersion: keepForSameSource(table.factsVersion),
          sourceFileId: target.sourceFileId,
          sourceSha256Hex: target.sourceSha256Hex,
          structureBuiltAt: builtAt,
          structureCiphertext: sealed.ciphertext,
          structureIv: sealed.iv,
          structureSource: source,
          structureVersion: DOCUMENT_STRUCTURE_VERSION,
          updatedAt: builtAt,
        },
        setWhere: sql`NOT (
          ${table.sourceSha256Hex} = excluded.source_sha256_hex
          AND COALESCE(${table.structureVersion}, 0) >= excluded.structure_version
          AND ${sourceRank(table.structureSource)} > ${sourceRank(sql`excluded.structure_source`)}
        )`,
      });
    return true;
  });
};
