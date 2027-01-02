/**
 * Shared resolution step for the entity version diff and AI
 * change-summary endpoints: turn a version ID into plain text for
 * that version's DOCX file and its predecessor's, after validating
 * the version belongs to the workspace. Mirrors the lookup in
 * `compute-version-diff.ts`, but returns the extracted text instead
 * of persisting stats.
 */

import { Result } from "better-result";
import { and, desc, eq, inArray, isNull, lt } from "drizzle-orm";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import type { ExtractedParagraph } from "@stll/docx-engine/types";

import type { SafeDb } from "@/api/db/safe-db-types";
import { entityVersions, fields } from "@/api/db/schema";
import type { FieldContent } from "@/api/db/schema-validators";
import type { SafeId } from "@/api/lib/branded-types";
import { extractDocxDocument } from "@/api/lib/docx/extract-text";
import { docxParserRefusalHandlerError } from "@/api/lib/errors/handler-error-resolution";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { readStoredFile } from "@/api/lib/file-scan/stored-file";
import { createFileKey } from "@/api/lib/files/utils";
import { LIMITS } from "@/api/lib/limits";
import type { RequestBudget } from "@/api/lib/load/request-budget";

type LoadEntityVersionDiffSourcesOptions = {
  safeDb: SafeDb;
  workspaceId: SafeId<"workspace">;
  organizationId: SafeId<"organization">;
  entityId: SafeId<"entity">;
  versionId: SafeId<"entityVersion">;
  budget?: RequestBudget | undefined;
};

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

export const loadEntityVersionDiffSources = async function* ({
  safeDb,
  workspaceId,
  organizationId,
  entityId,
  versionId,
  budget,
}: LoadEntityVersionDiffSourcesOptions) {
  const loaded = yield* Result.await(
    safeDb(async (tx) => {
      const version = await tx.query.entityVersions.findFirst({
        where: {
          id: { eq: versionId },
          entityId: { eq: entityId },
          workspaceId: { eq: workspaceId },
          deletedAt: { isNull: true },
        },
        columns: { versionNumber: true },
      });

      if (!version) {
        return { status: "not-found" as const };
      }

      const previousRows = await tx
        .select({ id: entityVersions.id })
        .from(entityVersions)
        .where(
          and(
            eq(entityVersions.entityId, entityId),
            eq(entityVersions.workspaceId, workspaceId),
            lt(entityVersions.versionNumber, version.versionNumber),
            isNull(entityVersions.deletedAt),
          ),
        )
        .orderBy(desc(entityVersions.versionNumber))
        .limit(1);
      const previousVersionId = previousRows.at(0)?.id ?? null;

      const versionIds = [
        versionId,
        ...(previousVersionId ? [previousVersionId] : []),
      ];
      // Join entity_versions and require a live (non-tombstoned) version in
      // the SAME query as the content read so a concurrent tombstone drops its
      // fields atomically.
      // SAFETY: at most two version ids (current + previous); each version's
      // fields are bounded by LIMITS.propertiesCount via the unique
      // (propertyId, entityVersionId) index.
      const fieldRows = await tx
        .select({
          entityVersionId: fields.entityVersionId,
          content: fields.content,
        })
        .from(fields)
        .innerJoin(
          entityVersions,
          eq(entityVersions.id, fields.entityVersionId),
        )
        .where(
          and(
            inArray(fields.entityVersionId, versionIds),
            eq(fields.workspaceId, workspaceId),
            isNull(entityVersions.deletedAt),
          ),
        );

      return { status: "ok" as const, previousVersionId, fieldRows };
    }),
  );

  if (loaded.status === "not-found") {
    return yield* Result.err(
      new HandlerError({ status: 404, message: "Version not found" }),
    );
  }

  const { previousVersionId, fieldRows } = loaded;

  const currentFile = findDocxFile(
    fieldRows.filter((f) => f.entityVersionId === versionId),
  );
  if (!currentFile) {
    return yield* Result.err(
      new HandlerError({
        status: 400,
        message: "Version does not contain a DOCX file",
      }),
    );
  }

  // The previous version may predate DOCX uploads (or hold another
  // format); diff against the empty document in that case.
  const previousFile = previousVersionId
    ? findDocxFile(
        fieldRows.filter((f) => f.entityVersionId === previousVersionId),
      )
    : null;

  const readVersionError = (cause: unknown): HandlerError => {
    const refusal = docxParserRefusalHandlerError(cause);
    if (refusal !== null) {
      return refusal;
    }
    const error = new HandlerError({
      status: 500,
      message: "Failed to read version content",
      cause,
    });
    return budget ? budget.explain(error) : error;
  };

  const loadedFiles = yield* Result.await(
    Result.tryPromise({
      try: async () => {
        const loadStored = async (fileId: string) =>
          await readStoredFile({
            key: createFileKey({
              organizationId,
              workspaceId,
              fileId,
              mimeType: DOCX_MIME_TYPE,
            }),
            mimeType: DOCX_MIME_TYPE,
            ...(budget === undefined ? {} : { signal: budget.signal }),
          });
        const [currentStored, prevStored] = await Promise.all([
          loadStored(currentFile.id),
          !previousFile || previousFile.id === currentFile.id
            ? Promise.resolve(null)
            : loadStored(previousFile.id),
        ]);
        return { currentStored, prevStored };
      },
      catch: readVersionError,
    }),
  );

  const sharedDeadlineAtMs =
    budget === undefined
      ? performance.now() + LIMITS.docxLightInteractiveTotalDeadlineMs
      : performance.now() + (yield* budget.remaining());

  const texts = yield* Result.await(
    Result.tryPromise({
      try: async () => {
        const currentExtracted = await extractDocxDocument(
          loadedFiles.currentStored,
          {
            signal: budget?.signal,
            deadlineAtMs: sharedDeadlineAtMs,
          },
        );
        const currentText = currentExtracted.paragraphs
          .map((p) => p.text)
          .join("\n");
        let prevText = "";
        let prevParagraphs: ExtractedParagraph[] = [];
        if (previousFile && previousFile.id === currentFile.id) {
          prevText = currentText;
          prevParagraphs = currentExtracted.paragraphs;
        } else if (loadedFiles.prevStored !== null) {
          const prevExtracted = await extractDocxDocument(
            loadedFiles.prevStored,
            {
              signal: budget?.signal,
              deadlineAtMs: sharedDeadlineAtMs,
            },
          );
          prevText = prevExtracted.paragraphs.map((p) => p.text).join("\n");
          prevParagraphs = prevExtracted.paragraphs;
        }
        return {
          currentText,
          currentParagraphs: currentExtracted.paragraphs,
          prevText,
          prevParagraphs,
        };
      },
      catch: readVersionError,
    }),
  );

  return texts;
};

type LoadEntityVersionDocxTextOptions = {
  safeDb: SafeDb;
  workspaceId: SafeId<"workspace">;
  organizationId: SafeId<"organization">;
  entityId: SafeId<"entity">;
  versionId: SafeId<"entityVersion">;
};

// Extract the plain text of one entity version's DOCX file, after validating
// the version belongs to the workspace and entity. Powers arbitrary two-version
// comparison (the diff-against-predecessor case stays in
// `loadEntityVersionDiffSources`).
export const loadEntityVersionDocxText = async function* ({
  safeDb,
  workspaceId,
  organizationId,
  entityId,
  versionId,
}: LoadEntityVersionDocxTextOptions) {
  // Read the version and its fields in one tombstone-checked query. Fetching
  // the fields separately (keyed only by entityVersionId) after the version's
  // `deletedAt IS NULL` check left a TOCTOU window that could surface a
  // just-withdrawn version's DOCX content.
  const version = yield* Result.await(
    safeDb((tx) =>
      tx.query.entityVersions.findFirst({
        where: {
          id: { eq: versionId },
          entityId: { eq: entityId },
          workspaceId: { eq: workspaceId },
          deletedAt: { isNull: true },
        },
        columns: { id: true },
        with: {
          // SAFETY: one version's fields, bounded by LIMITS.propertiesCount via
          // the unique (propertyId, entityVersionId) index.
          fields: { columns: { content: true } },
        },
      }),
    ),
  );
  if (!version) {
    return Result.err(
      new HandlerError({ status: 404, message: "Version not found" }),
    );
  }

  const file = findDocxFile(version.fields);
  if (!file) {
    return Result.err(
      new HandlerError({
        status: 400,
        message: "Version does not contain a DOCX file",
      }),
    );
  }

  const text = yield* Result.await(
    Result.tryPromise({
      try: async () => {
        const stored = await readStoredFile({
          key: createFileKey({
            organizationId,
            workspaceId,
            fileId: file.id,
            mimeType: DOCX_MIME_TYPE,
          }),
          mimeType: DOCX_MIME_TYPE,
        });
        const extracted = await extractDocxDocument(stored);
        return extracted.paragraphs.map((p) => p.text).join("\n");
      },
      catch: (cause) =>
        new HandlerError({
          status: 500,
          message: "Failed to read version content",
          cause,
        }),
    }),
  );

  return Result.ok(text);
};
