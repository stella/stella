/**
 * Shared resolution step for the entity version diff and AI
 * change-summary endpoints: turn a version ID into plain text for
 * that version's DOCX file and its predecessor's, after validating
 * the version belongs to the workspace. Mirrors the lookup in
 * `compute-version-diff.ts`, but returns the extracted text instead
 * of persisting stats.
 */

import { Result } from "better-result";
import { and, asc, desc, eq, inArray, isNull, lt } from "drizzle-orm";

import {
  VERSION_FILE_REQUIRED_ERROR_CODE,
  VERSION_PREDECESSOR_CHANGED_ERROR_CODE,
  VERSION_PREDECESSOR_NOT_DOCX_ERROR_CODE,
} from "@stll/api-contract";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import type { ExtractedParagraph } from "@stll/docx-engine/types";

import type { SafeDb } from "@/api/db/safe-db-types";
import { entityVersions, fields } from "@/api/db/schema";
import type { FieldContent } from "@/api/db/schema-validators";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { extractDocxDocument } from "@/api/lib/docx/extract-text";
import { readVersionNotes } from "@/api/lib/docx/version-notes";
import type { VersionNotes } from "@/api/lib/docx/version-notes";
import type {
  buildVersionChanges,
  VersionComparisonOptions,
} from "@/api/lib/entity-versions/version-changes";
import { docxParserRefusalHandlerError } from "@/api/lib/errors/handler-error-resolution";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import type { ScannedFile } from "@/api/lib/file-scan/scanned-file";
import { readStoredFile } from "@/api/lib/file-scan/stored-file";
import { createFileKey } from "@/api/lib/files/utils";
import { LIMITS } from "@/api/lib/limits";
import type {
  RequestBudget,
  RequestOutOfTimeError,
} from "@/api/lib/load/request-budget";

type LoadEntityVersionDiffSourcesOptions = {
  safeDb: SafeDb;
  workspaceId: SafeId<"workspace">;
  organizationId: SafeId<"organization">;
  entityId: SafeId<"entity">;
  versionId: SafeId<"entityVersion">;
  /** The file of this version to compare, with the one the previous version
   *  holds in the same property. Without it, the only DOCX file. */
  fieldId?: SafeId<"field"> | undefined;
  /** The version the client compares with; a deletion can make it another. */
  previousVersionId?: SafeId<"entityVersion"> | undefined;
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

const readVersionError = (
  cause: unknown,
  budget: RequestBudget | undefined,
): HandlerError => {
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

type VersionFieldsQuery = Pick<
  LoadEntityVersionDiffSourcesOptions,
  "workspaceId" | "entityId" | "versionId" | "fieldId"
> & { expectedPreviousId: SafeId<"entityVersion"> | undefined };

/** The fields of one live version and of the one before it. */
const readVersionFields = async (
  tx: Transaction,
  {
    workspaceId,
    entityId,
    versionId,
    fieldId,
    expectedPreviousId,
  }: VersionFieldsQuery,
) => {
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

  if (
    expectedPreviousId !== undefined &&
    expectedPreviousId !== previousVersionId
  ) {
    return { status: "predecessor-changed" as const };
  }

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
      id: fields.id,
      propertyId: fields.propertyId,
      entityVersionId: fields.entityVersionId,
      content: fields.content,
    })
    .from(fields)
    .innerJoin(entityVersions, eq(entityVersions.id, fields.entityVersionId))
    .where(
      and(
        inArray(fields.entityVersionId, versionIds),
        eq(fields.workspaceId, workspaceId),
        isNull(entityVersions.deletedAt),
      ),
    )
    .orderBy(asc(fields.propertyId))
    .limit(versionIds.length * LIMITS.propertiesCount);

  if (
    fieldId !== undefined &&
    !fieldRows.some(
      (field) => field.id === fieldId && field.entityVersionId === versionId,
    )
  ) {
    return { status: "not-found" as const };
  }

  return { status: "ok" as const, previousVersionId, fieldRows };
};

export const loadEntityVersionDiffSources = async function* ({
  safeDb,
  workspaceId,
  organizationId,
  entityId,
  versionId,
  fieldId,
  previousVersionId: expectedPreviousId,
  budget,
}: LoadEntityVersionDiffSourcesOptions) {
  const loaded = yield* Result.await(
    safeDb(
      async (tx) =>
        await readVersionFields(tx, {
          workspaceId,
          entityId,
          versionId,
          fieldId,
          expectedPreviousId,
        }),
    ),
  );

  if (loaded.status === "not-found") {
    return yield* Result.err(
      new HandlerError({ status: 404, message: "Version not found" }),
    );
  }

  if (loaded.status === "predecessor-changed") {
    return yield* Result.err(
      new HandlerError({
        status: 409,
        code: VERSION_PREDECESSOR_CHANGED_ERROR_CODE,
        message: "The version before this one is no longer the given one",
        hint: "Load the versions again and compare with the one before.",
      }),
    );
  }

  const { previousVersionId, fieldRows } = loaded;

  const docxFields = fieldRows.filter(
    (field) =>
      field.entityVersionId === versionId &&
      (fieldId === undefined || field.id === fieldId) &&
      findDocxFile([field]) !== null,
  );
  if (docxFields.length > 1) {
    return yield* Result.err(
      new HandlerError({
        status: 400,
        code: VERSION_FILE_REQUIRED_ERROR_CODE,
        message: "The version holds more than one DOCX file",
        hint: "Name the file to compare with fieldId.",
      }),
    );
  }
  const currentField = docxFields.at(0);
  const currentFile = currentField ? findDocxFile([currentField]) : null;
  if (!currentField || !currentFile) {
    return yield* Result.err(
      new HandlerError({
        status: 400,
        message: "Version does not contain a DOCX file",
      }),
    );
  }

  const previousFile = findDocxFile(
    fieldRows.filter(
      (field) =>
        field.entityVersionId === previousVersionId &&
        field.propertyId === currentField.propertyId,
    ),
  );
  // Only the first version is compared with an empty document: read against a
  // PDF, every clause would look new.
  if (previousVersionId !== null && !previousFile) {
    return yield* Result.err(
      new HandlerError({
        status: 400,
        code: VERSION_PREDECESSOR_NOT_DOCX_ERROR_CODE,
        message: "The previous version does not contain a DOCX file",
        hint: "Compare the two versions as documents instead.",
      }),
    );
  }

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
      catch: (cause) => readVersionError(cause, budget),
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
          currentStored: loadedFiles.currentStored,
          prevText,
          prevParagraphs,
          /** Null for the first version, and where both hold one file. */
          prevStored: loadedFiles.prevStored,
          isSameFile: previousFile?.id === currentFile.id,
        };
      },
      catch: (cause) => readVersionError(cause, budget),
    }),
  );

  return texts;
};

type VersionSources = {
  currentStored: ScannedFile;
  prevStored: ScannedFile | null;
  isSameFile: boolean;
};

/** The notes of both versions, or that they differ and cannot be read. */
export const loadEntityVersionNotes = async function* (
  { currentStored, isSameFile, prevStored }: VersionSources,
  budget: RequestBudget,
) {
  if (isSameFile) {
    return { status: "read", previous: [], next: [] } satisfies VersionNotes;
  }
  const read = await readVersionNotes({
    previous: prevStored,
    next: currentStored,
    signal: budget.signal,
  });
  return yield* read.mapError((cause) => readVersionError(cause, budget));
};

type LoadEntityVersionComparisonOptions =
  LoadEntityVersionDiffSourcesOptions & {
    fieldId: SafeId<"field">;
    previousVersionId: SafeId<"entityVersion">;
    budget: RequestBudget;
  };

/** A comparison of two versions: `isOver` says when to stop working. */
type VersionComparison<T> = (
  previous: Parameters<typeof buildVersionChanges>[0],
  next: Parameters<typeof buildVersionChanges>[1],
  options: VersionComparisonOptions,
) => T;

/**
 * Both versions of one file with their notes, and a way to compare them that
 * ends with the request: work cut short is refused, never answered.
 */
export const loadEntityVersionComparison = async function* (
  options: LoadEntityVersionComparisonOptions,
) {
  const { budget } = options;
  const sources = yield* loadEntityVersionDiffSources(options);
  const { currentParagraphs, prevParagraphs } = sources;
  const notes = yield* loadEntityVersionNotes(sources, budget);
  const isRead = notes.status === "read";
  const previous = isRead
    ? [...prevParagraphs, ...notes.previous]
    : prevParagraphs;
  const next = isRead
    ? [...currentParagraphs, ...notes.next]
    : currentParagraphs;
  return {
    sources,
    compare: <T>(
      comparison: VersionComparison<T>,
    ): Result<T, RequestOutOfTimeError> => {
      const answer = comparison(previous, next, {
        notes: notes.status,
        isOver: () => Result.isError(budget.remaining()),
      });
      return budget.remaining().map(() => answer);
    },
  };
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
