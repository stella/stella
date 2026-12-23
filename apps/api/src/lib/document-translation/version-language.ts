/** The per-version document language written by native extraction. */

import { and, eq, isNull } from "drizzle-orm";

import type { DocumentTranslationSourceLanguageCode } from "@stll/api-contract/document-translation";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { entities, entityVersions } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import {
  withAggregateRowQuery,
  withAggregateTransaction,
} from "@/api/lib/db/aggregate-lock";

type RecordEntityVersionDetectedLanguageOptions = {
  entityId: SafeId<"entity">;
  entityVersionId: SafeId<"entityVersion">;
  workspaceId: SafeId<"workspace">;
  language: DocumentTranslationSourceLanguageCode;
};

/**
 * Stamp the declared language on a version, first writer wins.
 *
 * The `IS NULL` predicate makes a redelivered extraction converge: a second
 * call is a no-op instead of a competing overwrite. The document is locked
 * before its version, the order every other writer of the two takes: the
 * feature gate locks the document on a version write, so writing the version
 * first would wait for the document while holding what a dispatch waits for.
 */
export const recordEntityVersionDetectedLanguage = async (
  db: { transaction: ScopedDb },
  {
    entityId,
    entityVersionId,
    workspaceId,
    language,
  }: RecordEntityVersionDetectedLanguageOptions,
): Promise<void> => {
  await withAggregateTransaction(db, async (tx) => {
    await withAggregateRowQuery({
      tx,
      aggregate: "entity",
      id: { id: entityId, workspaceId },
      mode: "share",
      select: (lockTx) =>
        lockTx
          .select({ id: entities.id, workspaceId: entities.workspaceId })
          .from(entities),
    });
    await tx
      .update(entityVersions)
      .set({ detectedLanguage: language })
      .where(
        and(
          eq(entityVersions.id, entityVersionId),
          eq(entityVersions.workspaceId, workspaceId),
          isNull(entityVersions.deletedAt),
          isNull(entityVersions.detectedLanguage),
        ),
      );
  });
};
