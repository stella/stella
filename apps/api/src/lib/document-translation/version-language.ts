/** The per-version document language written by native extraction. */

import { isNull } from "drizzle-orm";

import type { DocumentTranslationSourceLanguageCode } from "@stll/api-contract/document-translation";

import { entityVersions } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import { updateEntityVersion } from "@/api/lib/entity-versions/update-entity-version";

type VersionLanguageDatabase = {
  transaction: <T>(run: (tx: Transaction) => Promise<T>) => Promise<T>;
};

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
 * call is a no-op instead of a competing overwrite.
 */
export const recordEntityVersionDetectedLanguage = async (
  db: VersionLanguageDatabase,
  {
    entityId,
    entityVersionId,
    workspaceId,
    language,
  }: RecordEntityVersionDetectedLanguageOptions,
): Promise<void> => {
  await withAggregateTransaction(
    db,
    async (tx) =>
      await updateEntityVersion({
        tx,
        workspaceId,
        entityId,
        versionId: entityVersionId,
        set: { detectedLanguage: language },
        where: isNull(entityVersions.detectedLanguage),
      }),
  );
};
