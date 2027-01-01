import { panic } from "better-result";
import { and, asc, eq, sql } from "drizzle-orm";

import { documentTypes, fields } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { readBounded } from "@/api/lib/db/read-bounded";
import { LIMITS } from "@/api/lib/limits";

type ReadClassifiedTypeNamesOptions = {
  tx: Pick<Transaction, "selectDistinct">;
  workspaceId: SafeId<"workspace">;
  classifierId: SafeId<"property">;
};

/** The type names the matter's documents were given, as they are stored. Which
 *  of them mean one type is for `document-type-names` to say, not for a query. Names
 *  only an earlier version of a document has are among them: they can offer a
 *  playbook, but a run takes a document by its current version alone. */
export const readClassifiedTypeNames = async ({
  tx,
  workspaceId,
  classifierId,
}: ReadClassifiedTypeNamesOptions): Promise<string[]> => {
  const name = sql<string | null>`nullif(${fields.content}->>'value', '')`;
  const read = await readBounded(
    tx
      .selectDistinct({ name })
      .from(fields)
      .where(
        and(
          eq(fields.workspaceId, workspaceId),
          eq(fields.propertyId, classifierId),
        ),
      ),
    LIMITS.entitiesCount,
  );
  return read.type === "overflow"
    ? panic("A matter has more type names than it may have documents", {
        cap: read.cap,
      })
    : read.rows.flatMap((row) => (row.name === null ? [] : [row.name]));
};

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
      .orderBy(asc(documentTypes.sortOrder), asc(documentTypes.key)),
    LIMITS.documentTypesCount,
  );
  return read.type === "overflow"
    ? panic("Document types exceed the organization's limit", { cap: read.cap })
    : read.rows;
};
