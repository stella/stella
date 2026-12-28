import { panic } from "better-result";
import type { InferInsertModel, SQL } from "drizzle-orm";
import { and, eq, isNull } from "drizzle-orm";

import { entityVersions } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { withAggregateLock } from "@/api/lib/db/aggregate-lock";

/** What is derived from a stored version, or noted on it, after it was written. */
type EntityVersionNotes = Partial<
  Pick<
    InferInsertModel<typeof entityVersions>,
    | "detectedLanguage"
    | "diffWordsAdded"
    | "diffWordsRemoved"
    | "emailFilingRefusal"
  >
>;

type UpdateEntityVersionOptions = {
  tx: Transaction;
  workspaceId: SafeId<"workspace">;
  entityId: SafeId<"entity">;
  versionId: SafeId<"entityVersion">;
  set: EntityVersionNotes;
  /** Narrows the write further, for example to a value that is still absent. */
  where?: SQL | undefined;
};

/**
 * Update a live version, the document locked first.
 *
 * Locks follow document, then version. An UPDATE locks the version row before
 * its feature gate trigger shares the document, so on its own it takes them in
 * the opposite order to every writer that holds the document. Sharing the
 * document in a statement of its own keeps one order.
 *
 * Returns the version's id, or `undefined` when no live version matched.
 */
export const updateEntityVersion = async ({
  tx,
  workspaceId,
  entityId,
  versionId,
  set,
  where,
}: UpdateEntityVersionOptions): Promise<
  SafeId<"entityVersion"> | undefined
> => {
  const document = await withAggregateLock({
    tx,
    aggregate: "entity",
    id: { id: entityId, workspaceId },
    mode: "share",
  });
  switch (document.status) {
    case "locked":
      break;
    case "missing":
      return undefined;
    case "busy":
      return panic("A lock that waits is never busy", document.error);
    default:
      document satisfies never;
      return panic("Unhandled document lock");
  }
  // audit: skip - derived values need no audit row; a caller that notes a
  // decision records it in the same transaction
  const updated = await tx
    .update(entityVersions)
    .set(set)
    .where(
      and(
        eq(entityVersions.id, versionId),
        eq(entityVersions.entityId, entityId),
        eq(entityVersions.workspaceId, workspaceId),
        isNull(entityVersions.deletedAt),
        where,
      ),
    )
    .returning({ id: entityVersions.id });
  return updated.at(0)?.id;
};
