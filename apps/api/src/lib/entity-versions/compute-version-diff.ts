import { isPanic, Result } from "better-result";
import { and, desc, eq, inArray, isNull, lt } from "drizzle-orm";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { entityVersions, fields } from "@/api/db/schema";
import type { FieldContent } from "@/api/db/schema-validators";
import type { SafeId } from "@/api/lib/branded-types";
import { updateEntityVersion } from "@/api/lib/entity-versions/update-entity-version";
import { countVersionDiffWords } from "@/api/lib/entity-versions/version-diff-word-counts";
import { compareScannedDocxVersions } from "@/api/lib/file-scan/document-parsers";
import { readStoredFile } from "@/api/lib/file-scan/stored-file";
import { createFileKey } from "@/api/lib/files/utils";

const VERSION_DIFF_STATS_SCOPES = ["text"] as const;

/**
 * Nothing else counts the words of a version later, so a step that fails is
 * made again here. Every step can be repeated: the reads change nothing, and
 * the write stores the same count for the same two files.
 */
const STEP_RETRY = {
  retry: {
    times: 3,
    delayMs: 500,
    backoff: "exponential" as const,
    shouldRetry: (cause: unknown) => !isPanic(cause),
  },
};

const repeated = async <T>(step: () => Promise<T>): Promise<T> => {
  const done = await Result.tryPromise(
    { try: step, catch: (cause) => cause },
    STEP_RETRY,
  );
  if (Result.isError(done)) {
    throw done.error;
  }
  return done.value;
};

type VersionDiffStatsOptions = {
  versionId: SafeId<"entityVersion">;
  entityId: SafeId<"entity">;
  scopedDb: ScopedDb;
  workspaceId: SafeId<"workspace">;
  organizationId: SafeId<"organization">;
};

/** The stored files of a version and its predecessor, or null when there is nothing to compare. */
const readComparedFiles = async ({
  versionId,
  entityId,
  scopedDb,
  workspaceId,
  organizationId,
}: VersionDiffStatsOptions) => {
  // Get the new version's number
  const newVersion = await scopedDb((tx) =>
    tx.query.entityVersions.findFirst({
      where: {
        id: { eq: versionId },
        workspaceId: { eq: workspaceId },
        deletedAt: { isNull: true },
      },
      columns: { versionNumber: true },
    }),
  );

  if (!newVersion || newVersion.versionNumber <= 1) {
    return null; // First version, nothing to diff
  }

  // Get the previous version
  const prevVersion = await scopedDb((tx) =>
    tx
      .select({ id: entityVersions.id })
      .from(entityVersions)
      .where(
        and(
          eq(entityVersions.entityId, entityId),
          eq(entityVersions.workspaceId, workspaceId),
          lt(entityVersions.versionNumber, newVersion.versionNumber),
          isNull(entityVersions.deletedAt),
        ),
      )
      .orderBy(desc(entityVersions.versionNumber))
      .limit(1),
  );

  const prevVersionId = prevVersion.at(0)?.id;
  if (!prevVersionId) {
    return null;
  }

  // Fetch DOCX fields for both versions in one query that joins entity_versions
  // and requires deletedAt IS NULL, so a version tombstoned between the lookups
  // above and this read cannot feed withdrawn content into the diff stats.
  const fieldRows = await scopedDb((tx) =>
    // SAFETY: two versions' fields, each bounded by LIMITS.propertiesCount via the unique (propertyId, entityVersionId) index
    tx
      .select({
        entityVersionId: fields.entityVersionId,
        content: fields.content,
      })
      .from(fields)
      .innerJoin(entityVersions, eq(entityVersions.id, fields.entityVersionId))
      .where(
        and(
          inArray(fields.entityVersionId, [versionId, prevVersionId]),
          eq(fields.workspaceId, workspaceId),
          isNull(entityVersions.deletedAt),
        ),
      ),
  );

  const findDocxFile = (
    fieldList: { content: FieldContent }[],
  ): Extract<FieldContent, { type: "file" }> | null => {
    for (const f of fieldList) {
      if (
        f.content.type === "file" &&
        f.content.mimeType === DOCX_MIME_TYPE &&
        !f.content.encrypted
      ) {
        return f.content;
      }
    }
    return null;
  };

  const newFile = findDocxFile(
    fieldRows.filter((f) => f.entityVersionId === versionId),
  );
  const prevFile = findDocxFile(
    fieldRows.filter((f) => f.entityVersionId === prevVersionId),
  );

  if (!newFile || !prevFile) {
    return null; // Non-DOCX versions
  }

  // Download both DOCX files
  const [newStored, prevStored] = await Promise.all([
    readStoredFile({
      key: createFileKey({
        organizationId,
        workspaceId,
        fileId: newFile.id,
        mimeType: DOCX_MIME_TYPE,
      }),
      mimeType: DOCX_MIME_TYPE,
    }),
    readStoredFile({
      key: createFileKey({
        organizationId,
        workspaceId,
        fileId: prevFile.id,
        mimeType: DOCX_MIME_TYPE,
      }),
      mimeType: DOCX_MIME_TYPE,
    }),
  ]);

  return { base: prevStored, revised: newStored };
};

/**
 * Compute word-level diff stats between a version and its
 * predecessor, then store the result on the version row.
 *
 * Runs detached after finalization; a failure that outlasts the repeats is
 * captured by the caller and does not block the user.
 */
export const computeVersionDiffStats = async (
  options: VersionDiffStatsOptions,
): Promise<void> => {
  const compared = await repeated(async () => await readComparedFiles(options));
  if (compared === null) {
    return;
  }

  const diff = await compareScannedDocxVersions(
    compared.base,
    compared.revised,
    { include: VERSION_DIFF_STATS_SCOPES },
  );
  const { wordsAdded, wordsRemoved } = countVersionDiffWords(diff);

  const { scopedDb, workspaceId, entityId, versionId } = options;
  await repeated(
    async () =>
      await scopedDb(
        async (tx) =>
          // audit: skip — derived diff stats cache, not a user-facing state
          // change; runs detached after the audited version write
          await updateEntityVersion({
            tx,
            workspaceId,
            entityId,
            versionId,
            set: { diffWordsAdded: wordsAdded, diffWordsRemoved: wordsRemoved },
          }),
      ),
  );
};
