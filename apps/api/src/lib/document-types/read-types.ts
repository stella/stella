import { panic } from "better-result";
import { asc, eq } from "drizzle-orm";

import { documentTypes } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { readBounded } from "@/api/lib/db/read-bounded";
import { LIMITS } from "@/api/lib/limits";

/** Every document type of the organization with the names it has and had, in
 *  display order. */
export const readDocumentTypes = async (
  tx: Pick<Transaction, "select">,
  organizationId: SafeId<"organization">,
) => {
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
