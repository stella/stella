import { panic } from "better-result";
import { asc, eq } from "drizzle-orm";

import { documentTypes } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { lockOrganizationDocumentTypes } from "@/api/lib/db/aggregate-lock";
import { readBounded } from "@/api/lib/db/read-bounded";
import { isDocumentTypeCalled } from "@/api/lib/document-types/type-names";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";

/**
 * The organization's document types, held until the transaction ends: no other
 * type is created or renamed meanwhile, so what the caller decides from the
 * names and the number of types still holds when it writes.
 */
export const lockDocumentTypeNames = async (
  tx: Transaction,
  organizationId: SafeId<"organization">,
) => {
  await lockOrganizationDocumentTypes(tx, organizationId);
  const read = await readBounded(
    tx
      .select({
        id: documentTypes.id,
        key: documentTypes.key,
        label: documentTypes.label,
        formerNames: documentTypes.formerNames,
        sortOrder: documentTypes.sortOrder,
      })
      .from(documentTypes)
      .where(eq(documentTypes.organizationId, organizationId))
      .orderBy(asc(documentTypes.sortOrder), asc(documentTypes.id)),
    LIMITS.documentTypesCount,
  );
  return read.type === "overflow"
    ? panic("Document types exceed the organization's limit", { cap: read.cap })
    : read.rows;
};

/** The name belongs to `holder`: it is called so, or it was before. */
export const documentTypeNameTaken = (
  holder: { label: string },
  name: string,
) => {
  const refusal = {
    status: 409,
    documentTypeName: holder.label,
    retryable: false,
  } as const;
  return isDocumentTypeCalled(holder, name)
    ? new HandlerError({
        ...refusal,
        code: "document_type_name_taken",
        message: "Another document type already has this name",
        hint: "Choose a name no other document type of the organization has.",
      })
    : new HandlerError({
        ...refusal,
        code: "document_type_former_name_taken",
        message: `The document type "${holder.label}" had this name before`,
        hint: "Documents may still carry the former name, so it stays with that type. Choose another name, or give that type its former name back.",
      });
};

export const documentTypeFormerNamesFull = () =>
  new HandlerError({
    status: 409,
    code: "document_type_former_names_full",
    message: `A document type keeps at most ${String(LIMITS.documentTypeFormerNamesCount)} former names`,
    hint: "Give the type one of its former names back, or create a new document type.",
    retryable: false,
  });
