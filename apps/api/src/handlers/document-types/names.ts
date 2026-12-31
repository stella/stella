import { panic } from "better-result";
import { asc, eq } from "drizzle-orm";

import { documentTypes } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { lockOrganizationDocumentTypes } from "@/api/lib/db/aggregate-lock";
import { readBounded } from "@/api/lib/db/read-bounded";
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

/** Documents are matched to a type by its name, whatever case it is typed in. */
export const isSameDocumentTypeName = (left: string, right: string): boolean =>
  left.trim().toLowerCase() === right.trim().toLowerCase();

export const documentTypeNameTaken = () =>
  new HandlerError({
    status: 409,
    code: "document_type_name_taken",
    message: "Another document type already has this name",
    hint: "Choose a name no other document type of the organization has.",
    retryable: false,
  });
