import { panic, Result } from "better-result";
import { and, asc, desc, eq } from "drizzle-orm";
import * as v from "valibot";

import {
  LIBRARY_EDITION_LABEL_MAX_LENGTH,
  LIBRARY_EDITION_NOT_FOUND_CODE,
  LIBRARY_ELI_MAX_LENGTH,
  LIBRARY_ISBN_MAX_LENGTH,
  LIBRARY_JURISDICTION_MAX_LENGTH,
  LIBRARY_LANGUAGE_MAX_LENGTH,
  LIBRARY_PUBLICATION_PLACE_MAX_LENGTH,
  LIBRARY_PUBLICATION_YEAR_MAX,
  LIBRARY_PUBLICATION_YEAR_MIN,
  LIBRARY_PUBLISHER_MAX_LENGTH,
  LIBRARY_SOURCE_EMPTY_CODE,
  LIBRARY_WORK_AUTHOR_MAX_LENGTH,
  LIBRARY_WORK_AUTHORS_MAX_COUNT,
  LIBRARY_WORK_KINDS,
  LIBRARY_WORK_NOT_FOUND_CODE,
  LIBRARY_WORK_TITLE_MAX_LENGTH,
} from "@stll/api-contract/library";
import { libraryContributorsSchema } from "@stll/api-contract/library-contributors";
import { LIBRARY_IMPORT_MAX_FILES } from "@stll/api-contract/library-markdown";
import { Temporal } from "@stll/time";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import {
  libraryEditions,
  libraryIngestionJobs,
  libraryRevisionParts,
  libraryRevisions,
  librarySourceFiles,
  libraryWorks,
} from "@/api/db/schema";
import {
  extractCitations,
  normalizeDecisionIdentifierValueIn,
} from "@/api/handlers/case-law/ingestion/citation-extractor";
import {
  editorialCutoffDateSchema,
  type ScannedLibraryImportInput,
} from "@/api/handlers/library/imports/previews/create";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { retirePublishedObjectCleanupIntentsInTransaction } from "@/api/lib/buffer-intent-reconciliation";
import { fileSchema, resourceIdSchema } from "@/api/lib/custom-schema";
import { readCapped } from "@/api/lib/db/read-bounded";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { type FileKey, storedKeyForOrganization } from "@/api/lib/file-key";
import { readTenantStoredFile } from "@/api/lib/file-scan/stored-file";
import { normalizeLibraryEli } from "@/api/lib/library/act-address";
import {
  assembleMultiPartLibraryRevision,
  type MultiPartRevisionInput,
} from "@/api/lib/library/assemble-revision";
import {
  libraryPeopleColumns,
  namesPeopleOnce,
  PEOPLE_GIVEN_TWICE_MESSAGE,
} from "@/api/lib/library/contributors";
import {
  cutoffOfNewEdition,
  type DerivedLibraryFileMetadata,
  statedActOfFiles,
  toDerivedMetadataSnapshot,
} from "@/api/lib/library/derive-metadata";
import { readScannedMetadata } from "@/api/lib/library/opening-text";
import { libraryProcessingMode } from "@/api/lib/library/process-revision";
import {
  cleanupLibrarySourceObject,
  lockLibrarySourcePublication,
  type PreparedLibrarySourceWrite,
  scanLibrarySourceFile,
  type ScannedLibrarySource,
  storeLibraryEditionSource,
  validateLibrarySourceFormat,
} from "@/api/lib/library/source-upload";
import {
  type LawReaders,
  readMarkdownBooks,
  readStatedLawBeforeSaving,
} from "@/api/lib/library/stated-law-before-saving";
import { FILE_SIZE_LIMIT_BYTES } from "@/api/lib/limits";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";
import { sanitizeFilename } from "@/api/lib/sanitize-filename";

const trimmedString = (maxLength: number) =>
  v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(maxLength));

const importPartManifestSchema = v.strictObject({
  fileIndex: v.pipe(v.number(), v.integer(), v.minValue(0)),
  logicalPartId: trimmedString(64),
  partLabel: trimmedString(256),
  volumeLabel: v.optional(v.nullable(trimmedString(128))),
});

export const importCommitManifestSchema = v.pipe(
  v.strictObject({
    mode: v.picklist(["new_work", "new_edition", "append_parts"]),
    workId: v.optional(resourceIdSchema("libraryWork")),
    editionId: v.optional(resourceIdSchema("libraryEdition")),
    title: v.optional(trimmedString(LIBRARY_WORK_TITLE_MAX_LENGTH)),
    authors: v.optional(
      v.pipe(
        v.array(trimmedString(LIBRARY_WORK_AUTHOR_MAX_LENGTH)),
        v.maxLength(LIBRARY_WORK_AUTHORS_MAX_COUNT),
      ),
    ),
    contributors: v.optional(libraryContributorsSchema),
    workKind: v.optional(v.picklist(LIBRARY_WORK_KINDS)),
    editionLabel: v.optional(trimmedString(LIBRARY_EDITION_LABEL_MAX_LENGTH)),
    publicationYear: v.optional(
      v.nullable(
        v.pipe(
          v.number(),
          v.integer(),
          v.minValue(LIBRARY_PUBLICATION_YEAR_MIN),
          v.maxValue(LIBRARY_PUBLICATION_YEAR_MAX),
        ),
      ),
    ),
    publisher: v.optional(
      v.nullable(trimmedString(LIBRARY_PUBLISHER_MAX_LENGTH)),
    ),
    publicationPlace: v.optional(
      v.nullable(trimmedString(LIBRARY_PUBLICATION_PLACE_MAX_LENGTH)),
    ),
    isbn: v.optional(v.nullable(trimmedString(LIBRARY_ISBN_MAX_LENGTH))),
    language: v.optional(
      v.nullable(trimmedString(LIBRARY_LANGUAGE_MAX_LENGTH)),
    ),
    jurisdiction: v.optional(
      v.nullable(trimmedString(LIBRARY_JURISDICTION_MAX_LENGTH)),
    ),
    primaryActEli: v.optional(
      v.nullable(trimmedString(LIBRARY_ELI_MAX_LENGTH)),
    ),
    editorialCutoffDate: v.optional(editorialCutoffDateSchema),
    parts: v.pipe(
      v.array(importPartManifestSchema),
      v.minLength(1),
      v.maxLength(LIBRARY_IMPORT_MAX_FILES),
    ),
  }),
  v.check((book) => namesPeopleOnce(book), PEOPLE_GIVEN_TWICE_MESSAGE),
);

type ImportCommitManifest = v.InferOutput<typeof importCommitManifestSchema>;

const commitLibraryImportBodySchema = v.strictObject({
  manifestJson: v.pipe(v.string(), v.minLength(2), v.maxLength(200_000)),
  files: v.union([
    fileSchema({ maxBytes: FILE_SIZE_LIMIT_BYTES.document }),
    v.pipe(
      v.array(fileSchema({ maxBytes: FILE_SIZE_LIMIT_BYTES.document })),
      v.minLength(1),
      v.maxLength(LIBRARY_IMPORT_MAX_FILES),
    ),
  ]),
});

const config = {
  effect: "write",
  contract: "patch",
  realtime: noResourceSetUpdates(
    "Internal library mutations invalidate organization-scoped library queries after a successful write.",
  ),
  aggregateMutation: {
    type: "independent",
    reason:
      "Commits a staged internal library import into new or appended edition revisions.",
  },
  contentDelivery: {
    type: "none",
    reason:
      "Stores scanned library source files and returns created work, edition, and revision metadata.",
  },
  description:
    "Commit a staged internal library import of 1 to 100 DOCX, PDF, EPUB, or Markdown files as a new work, a new edition, or additional parts assembled into a single searchable edition.",
  permissions: { libraryWork: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    reason: "knowledge_library_admin",
    consumesServices: false,
  },
  transport: {
    type: "file-input",
    input: {
      field: "files",
      required: true,
      mediaTypes: [],
    },
    alternative: {
      type: "complete",
      via: [
        "library.imports.uploads.create",
        "library.imports.uploads.commits.create",
      ],
      note: "Reserve presigned upload slots with library.imports.uploads.create, PUT each file to its signed URL, then call library.imports.uploads.commits.create with the manifest and upload IDs.",
    },
  },
  body: commitLibraryImportBodySchema,
} satisfies HandlerConfig;

const parseManifest = (raw: string) => {
  const jsonResult = Result.try((): unknown => JSON.parse(raw));
  if (Result.isError(jsonResult)) {
    return Result.err(
      new HandlerError({
        status: 400,
        code: LIBRARY_SOURCE_EMPTY_CODE,
        message: "Import manifest must be valid JSON.",
      }),
    );
  }
  const parsed = v.safeParse(importCommitManifestSchema, jsonResult.value);
  if (!parsed.success) {
    return Result.err(
      new HandlerError({
        status: 400,
        code: LIBRARY_SOURCE_EMPTY_CODE,
        message: "Import manifest failed validation.",
      }),
    );
  }
  return Result.ok(parsed.output);
};

type ExistingRevisionPart = {
  sourceFileId: SafeId<"librarySourceFile">;
  logicalPartId: string;
  ordinal: number;
  partLabel: string | null;
  volumeLabel: string | null;
  objectKey: FileKey;
  sha256Hex: string;
  mime: string;
  filename: string;
};

type ResolvedImportTarget = {
  /** The act of the existing work, or null for one that has none. */
  workPrimaryActEli: string | null;
  targetWorkId: SafeId<"libraryWork">;
  targetEditionId: SafeId<"libraryEdition">;
  /** The day of the law of an existing edition; null without one. */
  existingCutoffDate: string | null;
  nextRevisionNumber: number;
  existingParts: ExistingRevisionPart[];
};

const loadExistingRevisionPartInputs = async ({
  organizationId,
  existingParts,
}: {
  organizationId: SafeId<"organization">;
  existingParts: readonly ExistingRevisionPart[];
}): Promise<Result<MultiPartRevisionInput[], HandlerError>> => {
  if (existingParts.length === 0) {
    return Result.ok([]);
  }
  const loaded = await Result.tryPromise({
    try: async () =>
      await Promise.all(
        existingParts.map(async (part, idx) => {
          const scopedKey = storedKeyForOrganization(
            part.objectKey,
            organizationId,
          );
          if (!scopedKey) {
            return panic("Library source file key outside organization scope");
          }
          const file = await readTenantStoredFile({
            key: scopedKey,
            mimeType: part.mime,
            fileName: sanitizeFilename(part.filename),
            scope: { organizationId },
            signal: AbortSignal.timeout(30_000),
          });
          return {
            sourceFileId: part.sourceFileId,
            logicalPartId: part.logicalPartId,
            ordinal: idx,
            partLabel: part.partLabel ?? part.filename,
            volumeLabel: part.volumeLabel,
            sha256Hex: part.sha256Hex,
            file,
          } satisfies MultiPartRevisionInput;
        }),
      ),
    catch: (cause) =>
      new HandlerError({
        status: 500,
        code: "upstream_unavailable",
        message: "Failed to load previously imported parts for append.",
        cause,
      }),
  });
  return loaded;
};

const resolveImportTarget = async ({
  safeDb,
  organizationId,
  manifest,
}: {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  manifest: ImportCommitManifest;
}): Promise<Result<ResolvedImportTarget, HandlerError | SafeDbError>> => {
  if (manifest.mode === "new_work") {
    if (!manifest.title) {
      return Result.err(
        new HandlerError({
          status: 400,
          code: LIBRARY_SOURCE_EMPTY_CODE,
          message: "Title is required when creating a new library work.",
        }),
      );
    }
    return Result.ok({
      workPrimaryActEli: null,
      targetWorkId: createSafeId<"libraryWork">(),
      targetEditionId: createSafeId<"libraryEdition">(),
      nextRevisionNumber: 1,
      existingParts: [],
      existingCutoffDate: null,
    });
  }

  if (manifest.mode === "new_edition") {
    const workId = manifest.workId;
    if (!workId) {
      return Result.err(
        new HandlerError({
          status: 400,
          code: LIBRARY_SOURCE_EMPTY_CODE,
          message: "workId is required when creating a new edition.",
        }),
      );
    }
    const existingWork = await safeDb(async (tx) => {
      const [row] = await tx
        .select({
          id: libraryWorks.id,
          primaryActEli: libraryWorks.primaryActEli,
        })
        .from(libraryWorks)
        .where(
          and(
            eq(libraryWorks.id, workId),
            eq(libraryWorks.organizationId, organizationId),
          ),
        )
        .limit(1);
      return row ?? null;
    });
    if (Result.isError(existingWork)) {
      return existingWork;
    }
    if (!existingWork.value) {
      return Result.err(
        new HandlerError({
          status: 404,
          code: LIBRARY_WORK_NOT_FOUND_CODE,
          message: "Library work not found",
        }),
      );
    }
    return Result.ok({
      workPrimaryActEli: existingWork.value.primaryActEli,
      targetWorkId: existingWork.value.id,
      targetEditionId: createSafeId<"libraryEdition">(),
      nextRevisionNumber: 1,
      existingParts: [],
      existingCutoffDate: null,
    });
  }

  const editionId = manifest.editionId;
  if (!editionId) {
    return Result.err(
      new HandlerError({
        status: 400,
        code: LIBRARY_SOURCE_EMPTY_CODE,
        message: "editionId is required when appending parts.",
      }),
    );
  }
  const existingEdition = await safeDb(async (tx) => {
    const [row] = await tx
      .select({
        id: libraryEditions.id,
        workId: libraryEditions.workId,
        activeRevisionId: libraryEditions.activeRevisionId,
        editorialCutoffDate: libraryEditions.editorialCutoffDate,
      })
      .from(libraryEditions)
      .where(
        and(
          eq(libraryEditions.id, editionId),
          eq(libraryEditions.organizationId, organizationId),
        ),
      )
      .limit(1);
    if (!row) {
      return null;
    }
    const [latestRev] = await tx
      .select({
        id: libraryRevisions.id,
        revisionNumber: libraryRevisions.revisionNumber,
      })
      .from(libraryRevisions)
      .where(
        and(
          eq(libraryRevisions.editionId, row.id),
          eq(libraryRevisions.organizationId, organizationId),
        ),
      )
      .orderBy(desc(libraryRevisions.revisionNumber))
      .limit(1);
    const baseRevisionId = row.activeRevisionId ?? latestRev?.id ?? null;
    const emptyParts: ExistingRevisionPart[] = [];
    const existingPartsPage =
      baseRevisionId === null
        ? { rows: emptyParts, truncated: false }
        : await readCapped(
            tx
              .select({
                sourceFileId: libraryRevisionParts.sourceFileId,
                logicalPartId: libraryRevisionParts.logicalPartId,
                ordinal: libraryRevisionParts.ordinal,
                partLabel: libraryRevisionParts.partLabel,
                volumeLabel: libraryRevisionParts.volumeLabel,
                objectKey: librarySourceFiles.objectKey,
                sha256Hex: librarySourceFiles.sha256Hex,
                mime: librarySourceFiles.mime,
                filename: librarySourceFiles.filename,
              })
              .from(libraryRevisionParts)
              .innerJoin(
                librarySourceFiles,
                and(
                  eq(librarySourceFiles.id, libraryRevisionParts.sourceFileId),
                  eq(
                    librarySourceFiles.organizationId,
                    libraryRevisionParts.organizationId,
                  ),
                ),
              )
              .where(
                and(
                  eq(libraryRevisionParts.organizationId, organizationId),
                  eq(libraryRevisionParts.editionId, row.id),
                  eq(libraryRevisionParts.revisionId, baseRevisionId),
                ),
              )
              .orderBy(asc(libraryRevisionParts.ordinal)),
            200,
          );
    return {
      edition: row,
      nextRevisionNumber: (latestRev?.revisionNumber ?? 0) + 1,
      existingParts: existingPartsPage.rows,
      existingPartsTruncated: existingPartsPage.truncated,
    };
  });
  if (Result.isError(existingEdition)) {
    return existingEdition;
  }
  if (existingEdition.value?.existingPartsTruncated === true) {
    return Result.err(
      new HandlerError({
        status: 409,
        code: LIBRARY_SOURCE_EMPTY_CODE,
        message:
          "Existing edition exceeds the maximum supported part count for append_parts.",
      }),
    );
  }
  if (!existingEdition.value) {
    return Result.err(
      new HandlerError({
        status: 404,
        code: LIBRARY_EDITION_NOT_FOUND_CODE,
        message: "Library edition not found",
      }),
    );
  }
  return Result.ok({
    workPrimaryActEli: null,
    targetWorkId: existingEdition.value.edition.workId,
    targetEditionId: existingEdition.value.edition.id,
    nextRevisionNumber: existingEdition.value.nextRevisionNumber,
    existingParts: existingEdition.value.existingParts,
    existingCutoffDate: existingEdition.value.edition.editorialCutoffDate,
  });
};

type PreparedImportPart = {
  sourceFileId: SafeId<"librarySourceFile">;
  logicalPartId: string;
  ordinal: number;
  partLabel: string;
  volumeLabel: string | null;
  safeFilename: string;
  scanned: ScannedLibrarySource;
  stored: PreparedLibrarySourceWrite;
  derived: DerivedLibraryFileMetadata;
};

const validateManifestFileIndices = (
  manifest: { parts: readonly { fileIndex: number; partLabel: string }[] },
  fileCount: number,
): Result<void, HandlerError> => {
  for (const part of manifest.parts) {
    if (part.fileIndex >= fileCount) {
      return Result.err(
        new HandlerError({
          status: 400,
          code: LIBRARY_SOURCE_EMPTY_CODE,
          message: `Part "${part.partLabel}" references out-of-range file index ${String(part.fileIndex)}.`,
        }),
      );
    }
  }
  return Result.ok(undefined);
};

type PreparedImport = {
  parts: PreparedImportPart[];
  lawReaders: LawReaders;
};

const prepareImportParts = async ({
  safeDb,
  organizationId,
  editionId,
  manifest,
  inputs,
  existingInputs,
  existingCutoffDate,
}: {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  editionId: SafeId<"libraryEdition">;
  manifest: ImportCommitManifest;
  inputs: readonly ScannedLibraryImportInput[];
  existingInputs: readonly MultiPartRevisionInput[];
  existingCutoffDate: string | null;
}): Promise<Result<PreparedImport, HandlerError | SafeDbError>> => {
  const metadata = await readScannedMetadata(inputs);
  // A book that cannot be read is refused before anything is stored.
  for (const { fileIndex, partLabel } of manifest.parts) {
    const markdown = metadata[fileIndex]?.markdown;
    if (markdown && Result.isError(markdown)) {
      return Result.err(
        new HandlerError({
          status: 400,
          code: LIBRARY_SOURCE_EMPTY_CODE,
          message: `"${partLabel}" cannot be imported: ${markdown.error.message}`,
          cause: markdown.error,
        }),
      );
    }
  }
  const partEntries = manifest.parts.flatMap((partDef, ordinal) => {
    const input = inputs[partDef.fileIndex];
    const derived = metadata[partDef.fileIndex]?.derived;
    return input && derived ? [{ partDef, ordinal, input, derived }] : [];
  });
  const lawReaders = await readStatedLawBeforeSaving({
    books: [
      ...(await readMarkdownBooks(existingInputs.map(({ file }) => file))),
      ...manifest.parts.flatMap(({ fileIndex }) => {
        const markdown = metadata[fileIndex]?.markdown;
        return markdown && Result.isOk(markdown) ? [markdown.value] : [];
      }),
    ],
    editorialCutoffDate:
      manifest.mode === "append_parts"
        ? existingCutoffDate
        : cutoffOfNewEdition(
            manifest.editorialCutoffDate,
            partEntries.map(({ derived }) => derived),
          ),
    now: Temporal.Now.instant(),
  });
  if (Result.isError(lawReaders)) {
    return lawReaders;
  }
  // db-await-in-loop: each staged part uploads and records its own pending-upload intent
  const preparedResults = await Promise.all(
    partEntries.map(
      async ({
        partDef,
        ordinal,
        input: { scanned },
        derived,
      }): Promise<Result<PreparedImportPart, HandlerError | SafeDbError>> => {
        const safeFilename = sanitizeFilename(scanned.fileName);
        const storedResult = await storeLibraryEditionSource({
          safeDb,
          organizationId,
          editionId,
          source: scanned,
        });
        if (Result.isError(storedResult)) {
          return storedResult;
        }
        return Result.ok({
          sourceFileId: createSafeId<"librarySourceFile">(),
          logicalPartId: partDef.logicalPartId,
          ordinal,
          partLabel: partDef.partLabel,
          volumeLabel: partDef.volumeLabel ?? null,
          safeFilename,
          scanned,
          stored: storedResult.value,
          derived,
        });
      },
    ),
  );
  const preparedParts: PreparedImportPart[] = [];
  for (const partResult of preparedResults) {
    if (Result.isError(partResult)) {
      return Result.err(partResult.error);
    }
    preparedParts.push(partResult.value);
  }
  return Result.ok({ parts: preparedParts, lawReaders: lawReaders.value });
};

type CommitHandlerArgs = Parameters<
  Parameters<typeof createSafeRootHandler>[1]
>[0];

export const executeCommitLibraryImport = async ({
  safeDb,
  organizationId,
  user,
  manifest,
  inputs,
  recordAuditEvent,
}: {
  safeDb: CommitHandlerArgs["safeDb"];
  organizationId: SafeId<"organization">;
  user: CommitHandlerArgs["user"];
  manifest: ImportCommitManifest;
  inputs: readonly ScannedLibraryImportInput[];
  recordAuditEvent: CommitHandlerArgs["recordAuditEvent"];
}) => {
  const validIndices = validateManifestFileIndices(manifest, inputs.length);
  if (Result.isError(validIndices)) {
    return Result.err(validIndices.error);
  }

  const targetResult = await resolveImportTarget({
    safeDb,
    organizationId,
    manifest,
  });
  if (Result.isError(targetResult)) {
    return Result.err(targetResult.error);
  }
  const {
    workPrimaryActEli,
    targetWorkId,
    targetEditionId,
    nextRevisionNumber,
    existingParts,
    existingCutoffDate,
  } = targetResult.value;

  const existingAssemblyResult = await loadExistingRevisionPartInputs({
    organizationId,
    existingParts,
  });
  if (Result.isError(existingAssemblyResult)) {
    return Result.err(existingAssemblyResult.error);
  }
  const existingAssemblyInputs = existingAssemblyResult.value;

  const preparedResult = await prepareImportParts({
    safeDb,
    organizationId,
    editionId: targetEditionId,
    manifest,
    inputs,
    existingInputs: existingAssemblyInputs,
    existingCutoffDate,
  });
  if (Result.isError(preparedResult)) {
    return Result.err(preparedResult.error);
  }
  const { parts: preparedParts, lawReaders } = preparedResult.value;

  const firstPart = preparedParts[0];
  if (!firstPart) {
    return panic("Prepared library import had zero parts");
  }

  const revisionId = createSafeId<"libraryRevision">();
  const jobId = createSafeId<"libraryIngestionJob">();

  const persisted = await persistLibraryImportRows({
    safeDb,
    organizationId,
    user,
    manifest,
    workPrimaryActEli,
    targetWorkId,
    targetEditionId,
    nextRevisionNumber,
    revisionId,
    jobId,
    existingParts,
    preparedParts,
    firstPart,
    recordAuditEvent,
  });

  if (Result.isError(persisted)) {
    // db-await-in-loop: each uploaded part object cleans up its own S3 key and intent on rollback
    await Promise.all(
      preparedParts.map(
        async (part) =>
          await cleanupLibrarySourceObject({
            safeDb,
            organizationId,
            objectKey: part.stored.objectKey,
            intentIds: part.stored.intentIds,
            writeState: part.stored.writeState,
          }),
      ),
    );
    return Result.err(persisted.error);
  }

  const assemblyInputs: MultiPartRevisionInput[] = [
    ...existingAssemblyInputs,
    ...preparedParts.map((part, idx) => ({
      sourceFileId: part.sourceFileId,
      logicalPartId: part.logicalPartId,
      ordinal: existingParts.length + idx,
      partLabel: part.partLabel,
      volumeLabel: part.volumeLabel,
      sha256Hex: part.scanned.sha256Hex,
      file: part.scanned.file,
    })),
  ];

  const assembled = await assembleMultiPartLibraryRevision({
    safeDb,
    organizationId,
    editionId: targetEditionId,
    revisionId,
    parts: assemblyInputs,
    processingMode: persisted.value,
    lawReaders,
    caseLawExtractor: {
      extractCitations,
      normalizeDecisionIdentifierValueIn,
    },
    recordAuditEvent,
  });

  return Result.ok({
    workId: targetWorkId,
    editionId: targetEditionId,
    revisionId,
    partCount: assemblyInputs.length,
    parseStatus: Result.isOk(assembled)
      ? assembled.value.parseStatus
      : "failed",
    parseError: Result.isError(assembled) ? assembled.error.message : null,
    sectionCount: Result.isOk(assembled) ? assembled.value.sectionCount : 0,
    /** What was stored of the links to the law the revision's files state. */
    statedLinks: Result.isOk(assembled)
      ? assembled.value.citations
      : ({ type: "not_stored" } as const),
  });
};

/** The act an edition's files state, where it is not the act of its work. */
const actOverrideOf = (
  parts: readonly PreparedImportPart[],
  workPrimaryActEli: string | null,
): string | null => {
  const stated = statedActOfFiles(parts.map(({ derived }) => derived));
  return stated === null ||
    (workPrimaryActEli !== null &&
      normalizeLibraryEli(workPrimaryActEli) === stated.eli)
    ? null
    : stated.eli;
};

const persistLibraryImportRows = async ({
  safeDb,
  organizationId,
  user,
  manifest,
  workPrimaryActEli,
  targetWorkId,
  targetEditionId,
  nextRevisionNumber,
  revisionId,
  jobId,
  existingParts,
  preparedParts,
  firstPart,
  recordAuditEvent,
}: {
  safeDb: CommitHandlerArgs["safeDb"];
  organizationId: SafeId<"organization">;
  user: CommitHandlerArgs["user"];
  manifest: ImportCommitManifest;
  workPrimaryActEli: string | null;
  targetWorkId: SafeId<"libraryWork">;
  targetEditionId: SafeId<"libraryEdition">;
  nextRevisionNumber: number;
  revisionId: SafeId<"libraryRevision">;
  jobId: SafeId<"libraryIngestionJob">;
  existingParts: readonly ExistingRevisionPart[];
  preparedParts: readonly PreparedImportPart[];
  firstPart: PreparedImportPart;
  recordAuditEvent: CommitHandlerArgs["recordAuditEvent"];
}) => {
  const allIntentIds = preparedParts.flatMap((p) => p.stored.intentIds);
  return await safeDb(async (tx) => {
    await lockLibrarySourcePublication(tx, organizationId, allIntentIds);

    if (manifest.mode === "new_work") {
      await tx.insert(libraryWorks).values({
        id: targetWorkId,
        organizationId,
        title: manifest.title ?? firstPart.safeFilename,
        ...libraryPeopleColumns(manifest),
        workKind: manifest.workKind ?? "commentary",
        language: manifest.language ?? null,
        jurisdiction: manifest.jurisdiction ?? null,
        primaryActEli: manifest.primaryActEli ?? null,
        createdBy: user.id,
        updatedBy: user.id,
      });
    }

    if (manifest.mode !== "append_parts") {
      await tx.insert(libraryEditions).values({
        id: targetEditionId,
        organizationId,
        workId: targetWorkId,
        editionLabel: manifest.editionLabel ?? null,
        publicationYear: manifest.publicationYear ?? null,
        publisher: manifest.publisher ?? null,
        publicationPlace: manifest.publicationPlace ?? null,
        isbn: manifest.isbn ?? null,
        primaryActEliOverride:
          manifest.mode === "new_edition"
            ? actOverrideOf(preparedParts, workPrimaryActEli)
            : null,
        editorialCutoffDate: cutoffOfNewEdition(
          manifest.editorialCutoffDate,
          preparedParts.map(({ derived }) => derived),
        ),
        sourceObjectKey: firstPart.stored.objectKey,
        scanState: firstPart.stored.scanState,
        sourceSha256Hex: firstPart.scanned.sha256Hex,
        sourceMime: firstPart.scanned.mimeType,
        sourceFilename: firstPart.safeFilename,
        sourceByteSize: firstPart.scanned.byteSize,
        createdBy: user.id,
        updatedBy: user.id,
      });
    }

    await tx.insert(librarySourceFiles).values(
      preparedParts.map((part) => ({
        id: part.sourceFileId,
        organizationId,
        objectKey: part.stored.objectKey,
        scanState: part.stored.scanState,
        sha256Hex: part.scanned.sha256Hex,
        mime: part.scanned.mimeType,
        filename: part.safeFilename,
        byteSize: part.scanned.byteSize,
        derivedMetadata: toDerivedMetadataSnapshot(part.derived),
        createdBy: user.id,
      })),
    );

    await tx.insert(libraryRevisions).values({
      id: revisionId,
      organizationId,
      editionId: targetEditionId,
      revisionNumber: nextRevisionNumber,
      processorVersion: 1,
      parseStatus: "queued",
      citationStatus: "pending",
    });

    const existingPartRows = existingParts.map((part, idx) => ({
      id: createSafeId<"libraryRevisionPart">(),
      organizationId,
      editionId: targetEditionId,
      revisionId,
      sourceFileId: part.sourceFileId,
      logicalPartId: part.logicalPartId,
      ordinal: idx,
      partLabel: part.partLabel ?? part.filename,
      volumeLabel: part.volumeLabel,
    }));
    const newPartRows = preparedParts.map((part, idx) => ({
      id: createSafeId<"libraryRevisionPart">(),
      organizationId,
      editionId: targetEditionId,
      revisionId,
      sourceFileId: part.sourceFileId,
      logicalPartId: part.logicalPartId,
      ordinal: existingParts.length + idx,
      partLabel: part.partLabel,
      volumeLabel: part.volumeLabel,
    }));
    await tx
      .insert(libraryRevisionParts)
      .values([...existingPartRows, ...newPartRows]);

    await tx.insert(libraryIngestionJobs).values({
      id: jobId,
      organizationId,
      editionId: targetEditionId,
      revisionId,
      stage: "parse",
      status: "queued",
    });

    await retirePublishedObjectCleanupIntentsInTransaction({
      tx,
      intentIds: allIntentIds,
    });

    await recordAuditEvent(tx, {
      action: AUDIT_ACTION.CREATE,
      resourceType: AUDIT_RESOURCE_TYPE.LIBRARY_EDITION,
      resourceId: targetEditionId,
      changes: {
        imported: {
          old: null,
          new: {
            mode: manifest.mode,
            workId: targetWorkId,
            editionId: targetEditionId,
            revisionId,
            partCount: preparedParts.length,
          },
        },
      },
    });

    return await libraryProcessingMode(tx, organizationId);
  });
};

const commitLibraryImport = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, user, body, recordAuditEvent }) {
    const organizationId = session.activeOrganizationId;
    const manifest = yield* parseManifest(body.manifestJson);
    const rawFiles = Array.isArray(body.files) ? body.files : [body.files];
    yield* validateManifestFileIndices(manifest, rawFiles.length);

    const inputs: ScannedLibraryImportInput[] = [];
    for (const file of rawFiles) {
      const format = yield* validateLibrarySourceFormat(file);
      const scanned = yield* Result.await(scanLibrarySourceFile(file));
      inputs.push({ format, scanned });
    }

    return Result.ok(
      yield* Result.await(
        executeCommitLibraryImport({
          safeDb,
          organizationId,
          user,
          manifest,
          inputs,
          recordAuditEvent,
        }),
      ),
    );
  },
);

export default commitLibraryImport;
