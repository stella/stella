/** Server-side read of the document understanding records of one version. */

import { panic } from "better-result";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import * as v from "valibot";

import { documentUnderstandingRecords } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { decryptContent } from "@/api/lib/content-encryption";
import { readBounded } from "@/api/lib/db/read-bounded";
import {
  type DocumentDescription,
  documentDescriptionSchema,
} from "@/api/lib/document-understanding/description-layer";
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
  description: DescriptionLayerRead;
  facts: { state: DocumentUnderstandingLayerState };
};

type DescriptionLayerRead =
  | {
      state: Exclude<DocumentUnderstandingLayerState, "missing">;
      version: number;
      builtAt: Date;
      content: DocumentDescription;
    }
  | { state: "missing" };

/**
 * A stored layer, decrypted with its organization's key; null when the row
 * has none. A layer that does not decrypt is a failure, not an absence, so it
 * propagates.
 */
const decryptLayer = async (
  organizationId: SafeId<"organization">,
  ciphertext: Buffer | null,
  iv: Buffer | null,
): Promise<unknown> => {
  if (ciphertext === null || iv === null) {
    return null;
  }
  return JSON.parse(await decryptContent(organizationId, ciphertext, iv));
};

/**
 * The description layer as read: a decrypted description that no longer
 * matches its schema reads as missing rather than reaching a consumer.
 */
const readDescriptionLayer = async (row: {
  organizationId: SafeId<"organization">;
  descriptionCiphertext: Buffer | null;
  descriptionIv: Buffer | null;
  descriptionVersion: number | null;
  descriptionBuiltAt: Date | null;
}): Promise<DescriptionLayerRead> => {
  const parsed = v.safeParse(
    documentDescriptionSchema,
    await decryptLayer(
      row.organizationId,
      row.descriptionCiphertext,
      row.descriptionIv,
    ),
  );
  const state = documentUnderstandingLayerState("description", {
    hasContent: parsed.success,
    version: row.descriptionVersion,
  });
  return state !== "missing" &&
    parsed.success &&
    row.descriptionVersion !== null &&
    row.descriptionBuiltAt !== null
    ? {
        state,
        version: row.descriptionVersion,
        builtAt: row.descriptionBuiltAt,
        content: parsed.output,
      }
    : { state: "missing" };
};

const descriptionColumns = {
  descriptionBuiltAt: documentUnderstandingRecords.descriptionBuiltAt,
  descriptionCiphertext: documentUnderstandingRecords.descriptionCiphertext,
  descriptionIv: documentUnderstandingRecords.descriptionIv,
  descriptionVersion: documentUnderstandingRecords.descriptionVersion,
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
        ...descriptionColumns,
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
        await decryptLayer(
          row.organizationId,
          row.structureCiphertext,
          row.structureIv,
        ),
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
        description: await readDescriptionLayer(row),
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

export type DocumentDescriptionRead = {
  entityId: SafeId<"entity">;
  entityVersionId: SafeId<"entityVersion">;
  fieldId: SafeId<"field">;
  sourceFileId: string;
  sourceSha256Hex: string;
  workspaceId: SafeId<"workspace">;
  description: DescriptionLayerRead;
};

/**
 * The description layers of several entity versions of one workspace, read
 * through the caller's scoped transaction. A version without a record has no
 * row here.
 */
export const readDocumentDescriptions = async ({
  entityVersionIds,
  tx,
  workspaceId,
}: {
  entityVersionIds: readonly SafeId<"entityVersion">[];
  tx: Pick<Transaction, "select">;
  workspaceId: SafeId<"workspace">;
}): Promise<DocumentDescriptionRead[]> => {
  if (entityVersionIds.length === 0) {
    return [];
  }
  const read = await readBounded(
    tx
      .select({
        ...descriptionColumns,
        entityId: documentUnderstandingRecords.entityId,
        entityVersionId: documentUnderstandingRecords.entityVersionId,
        fieldId: documentUnderstandingRecords.fieldId,
        organizationId: documentUnderstandingRecords.organizationId,
        sourceFileId: documentUnderstandingRecords.sourceFileId,
        sourceSha256Hex: documentUnderstandingRecords.sourceSha256Hex,
        workspaceId: documentUnderstandingRecords.workspaceId,
      })
      .from(documentUnderstandingRecords)
      .where(
        and(
          eq(documentUnderstandingRecords.workspaceId, workspaceId),
          inArray(
            documentUnderstandingRecords.entityVersionId,
            entityVersionIds,
          ),
        ),
      )
      .orderBy(
        asc(documentUnderstandingRecords.entityVersionId),
        asc(documentUnderstandingRecords.fieldId),
      ),
    // At most one row per field of each version.
    entityVersionIds.length * LIMITS.propertiesCount,
  );
  const rows =
    read.type === "complete"
      ? read.rows
      : panic("Versions hold more records than they have fields");
  return await Promise.all(
    rows.map(async (row): Promise<DocumentDescriptionRead> => ({
      entityId: row.entityId,
      entityVersionId: row.entityVersionId,
      fieldId: row.fieldId,
      sourceFileId: row.sourceFileId,
      sourceSha256Hex: row.sourceSha256Hex,
      workspaceId: row.workspaceId,
      description: await readDescriptionLayer(row),
    })),
  );
};
