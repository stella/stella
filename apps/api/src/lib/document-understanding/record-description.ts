/** The one writer of a document understanding record's description layer. */

import { and, eq } from "drizzle-orm";

import { documentUnderstandingRecords } from "@/api/db/schema";
import type { RootDatabase } from "@/api/db/types";
import { encryptContent } from "@/api/lib/content-encryption";
import type { DocumentDescription } from "@/api/lib/document-understanding/description-layer";
import { DOCUMENT_DESCRIPTION_VERSION } from "@/api/lib/document-understanding/layers";
import type { DocumentStructureTarget } from "@/api/lib/document-understanding/record-structure";

const table = documentUnderstandingRecords;

/**
 * Store the description of one file of one entity version, encrypted with
 * the organization's key like every layer. It lands only on the record of the
 * same source bytes: a record rebuilt for new bytes since the description was
 * asked for keeps its layers empty for the next request.
 *
 * Returns false when no record holds those bytes.
 */
export const recordDocumentDescription = async (
  db: Pick<RootDatabase, "update">,
  {
    description,
    target,
  }: {
    description: DocumentDescription;
    target: Pick<
      DocumentStructureTarget,
      "entityVersionId" | "fieldId" | "organizationId" | "sourceSha256Hex"
    >;
  },
): Promise<boolean> => {
  const sealed = await encryptContent(
    target.organizationId,
    JSON.stringify(description),
  );
  const builtAt = new Date();
  // audit: skip - derived from a file the audited upload already stored
  const written = await db
    .update(table)
    .set({
      descriptionBuiltAt: builtAt,
      descriptionCiphertext: sealed.ciphertext,
      descriptionIv: sealed.iv,
      descriptionVersion: DOCUMENT_DESCRIPTION_VERSION,
      updatedAt: builtAt,
    })
    .where(
      and(
        eq(table.organizationId, target.organizationId),
        eq(table.entityVersionId, target.entityVersionId),
        eq(table.fieldId, target.fieldId),
        eq(table.sourceSha256Hex, target.sourceSha256Hex),
      ),
    )
    .returning({ id: table.id });
  return written.length > 0;
};
