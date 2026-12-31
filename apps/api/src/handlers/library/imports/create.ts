import { panic, Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { SERVICE_BUSY_CODE } from "@stll/api-contract/error";
import {
  LIBRARY_EDITION_BEING_READ_CODE,
  LIBRARY_EDITION_CHANGED_CODE,
  LIBRARY_EDITION_FILES_INCOMPLETE_CODE,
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
  LIBRARY_WORK_KINDS,
  LIBRARY_WORK_NOT_FOUND_CODE,
  LIBRARY_WORK_TITLE_MAX_LENGTH,
} from "@stll/api-contract/library";
import {
  libraryAuthorNamesSchema,
  libraryContributorsSchema,
} from "@stll/api-contract/library-contributors";
import { LIBRARY_IMPORT_MAX_FILES } from "@stll/api-contract/library-markdown";
import { Temporal } from "@stll/time";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import { libraryEditions, libraryWorks } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { libraryCaseLawExtractor } from "@/api/handlers/library/case-law-citations";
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
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { isTransientDocxParserError } from "@/api/lib/file-scan/docx-parser-errors";
import { normalizeLibraryEli } from "@/api/lib/library/act-address";
import {
  assembleLibraryBook,
  assembleMultiPartLibraryRevision,
  isLibraryRevisionSuperseded,
  LibraryRevisionSupersededError,
  type MultiPartRevisionInput,
  storeBookCitations,
  supersededLibraryRevision,
  writeAssembledBook,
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
import { loadListedFiles } from "@/api/lib/library/listed-files";
import { readScannedMetadata } from "@/api/lib/library/opening-text";
import {
  libraryProcessingMode,
  type ProcessedLibraryRevision,
  recordRevisionParseFailure,
  recordRevisionParseStart,
} from "@/api/lib/library/process-revision";
import {
  type ListedRevisionFile,
  readEditionFiles,
  recordLibraryRevision,
  withFreePartIds,
} from "@/api/lib/library/revision-files";
import { isLibraryEditionBeingRead } from "@/api/lib/library/revision-reading";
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
    authors: v.optional(libraryAuthorNamesSchema),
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

type ResolvedImportTarget = {
  /** The act of the existing work, or null for one that has none. */
  workPrimaryActEli: string | null;
  targetWorkId: SafeId<"libraryWork">;
  targetEditionId: SafeId<"libraryEdition">;
  /** The day of the law of an existing edition; null without one. */
  existingCutoffDate: string | null;
  /** The revision readers see, and the files a new one has to keep. */
  activeRevisionId: SafeId<"libraryRevision"> | null;
  existingParts: ListedRevisionFile[];
};

const resolveImportTarget = async ({
  safeDb,
  organizationId,
  manifest,
  recordAuditEvent,
}: {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  manifest: ImportCommitManifest;
  recordAuditEvent: CommitHandlerArgs["recordAuditEvent"];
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
      activeRevisionId: null,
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
      activeRevisionId: null,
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
    const [edition] = await tx
      .select({
        id: libraryEditions.id,
        workId: libraryEditions.workId,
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
    const files = await readEditionFiles({
      tx,
      organizationId,
      editionId,
      recordAuditEvent,
    });
    if (!edition || !files) {
      return null;
    }
    // The files of a book without text belong to the reading under way, which
    // one that is done sooner would replace.
    const isFirstReading =
      files.type === "complete" &&
      files.activeRevisionId === null &&
      (await isLibraryEditionBeingRead(tx, { organizationId, editionId }));
    return { edition, files, isFirstReading };
  });
  if (Result.isError(existingEdition)) {
    return existingEdition;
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
  const { edition, files, isFirstReading } = existingEdition.value;
  if (isFirstReading) {
    return Result.err(
      new HandlerError({
        status: 409,
        code: LIBRARY_EDITION_BEING_READ_CODE,
        message: "This edition is being read. Try again when it is done.",
      }),
    );
  }
  if (files.type === "incomplete") {
    return Result.err(
      new HandlerError({
        status: 409,
        code: LIBRARY_EDITION_FILES_INCOMPLETE_CODE,
        message:
          "The files this edition was read from cannot all be listed, so a file cannot be added without losing text. Import the book with all its files as a new edition.",
      }),
    );
  }
  return Result.ok({
    workPrimaryActEli: null,
    targetWorkId: edition.workId,
    targetEditionId: edition.id,
    activeRevisionId: files.activeRevisionId,
    existingParts: files.files,
    existingCutoffDate: edition.editorialCutoffDate,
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
  derived: DerivedLibraryFileMetadata;
};

type StoredImportPart = PreparedImportPart & {
  stored: PreparedLibrarySourceWrite;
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
  manifest,
  inputs,
  existingInputs,
  existingCutoffDate,
}: {
  manifest: ImportCommitManifest;
  inputs: readonly ScannedLibraryImportInput[];
  existingInputs: readonly MultiPartRevisionInput[];
  existingCutoffDate: string | null;
}): Promise<Result<PreparedImport, HandlerError>> => {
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
  return Result.ok({
    parts: partEntries.map(
      ({ partDef, ordinal, input: { scanned }, derived }) => ({
        sourceFileId: createSafeId<"librarySourceFile">(),
        logicalPartId: partDef.logicalPartId,
        ordinal,
        partLabel: partDef.partLabel,
        volumeLabel: partDef.volumeLabel ?? null,
        safeFilename: sanitizeFilename(scanned.fileName),
        scanned,
        derived,
      }),
    ),
    lawReaders: lawReaders.value,
  });
};

type StoreImportPartsOptions = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  editionId: SafeId<"libraryEdition">;
  parts: readonly PreparedImportPart[];
};

const storeImportParts = async ({
  safeDb,
  organizationId,
  editionId,
  parts,
}: StoreImportPartsOptions): Promise<
  Result<StoredImportPart[], HandlerError | SafeDbError>
> => {
  // db-await-in-loop: each staged part uploads and records its own pending-upload intent
  const results = await Promise.all(
    parts.map(
      async (
        part,
      ): Promise<Result<StoredImportPart, HandlerError | SafeDbError>> =>
        (
          await storeLibraryEditionSource({
            safeDb,
            organizationId,
            editionId,
            source: part.scanned,
          })
        ).map((stored) => ({ ...part, stored })),
    ),
  );
  const stored: StoredImportPart[] = [];
  for (const result of results) {
    if (Result.isError(result)) {
      return Result.err(result.error);
    }
    stored.push(result.value);
  }
  return Result.ok(stored);
};

type GiveBackImportPartsOptions = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  parts: readonly StoredImportPart[];
};

/** Removes the stored bytes of files that no row took over. */
const giveBackImportParts = async ({
  safeDb,
  organizationId,
  parts,
}: GiveBackImportPartsOptions): Promise<void> => {
  // db-await-in-loop: each uploaded part object cleans up its own S3 key and intent on rollback
  await Promise.all(
    parts.map(
      async ({ stored }) =>
        await cleanupLibrarySourceObject({
          safeDb,
          organizationId,
          objectKey: stored.objectKey,
          intentIds: stored.intentIds,
          writeState: stored.writeState,
        }),
    ),
  );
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
    recordAuditEvent,
  });
  if (Result.isError(targetResult)) {
    return Result.err(targetResult.error);
  }
  const {
    workPrimaryActEli,
    targetWorkId,
    targetEditionId,
    activeRevisionId,
    existingParts,
    existingCutoffDate,
  } = targetResult.value;

  const existingAssemblyResult = await loadListedFiles({
    organizationId,
    files: existingParts,
  });
  if (Result.isError(existingAssemblyResult)) {
    return Result.err(existingAssemblyResult.error);
  }
  const existingAssemblyInputs = existingAssemblyResult.value;

  const preparedResult = await prepareImportParts({
    manifest,
    inputs,
    existingInputs: existingAssemblyInputs,
    existingCutoffDate,
  });
  if (Result.isError(preparedResult)) {
    return Result.err(preparedResult.error);
  }
  const { lawReaders } = preparedResult.value;
  const preparedParts = withFreePartIds(
    preparedResult.value.parts,
    existingParts,
  );

  const revisionId = createSafeId<"libraryRevision">();
  const parts: MultiPartRevisionInput[] = [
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
  const revision: ImportedRevision = {
    safeDb,
    organizationId,
    user,
    manifest,
    workId: targetWorkId,
    editionId: targetEditionId,
    revisionId,
    activeRevisionId,
    keptParts: existingParts,
    addedParts: preparedParts,
    parts,
    lawReaders,
    workPrimaryActEli,
    recordAuditEvent,
  };
  const imported =
    manifest.mode === "append_parts"
      ? await addFilesToEdition(revision)
      : await createImportedEdition(revision);
  if (Result.isError(imported)) {
    return Result.err(imported.error);
  }
  const read = imported.value;
  return Result.ok({
    workId: targetWorkId,
    editionId: targetEditionId,
    revisionId,
    partCount: parts.length,
    parseStatus: read.type === "read" ? read.book.parseStatus : "failed",
    parseError: read.type === "read" ? null : read.message,
    sectionCount: read.type === "read" ? read.book.sectionCount : 0,
    /** What was stored of the links to the law the revision's files state. */
    statedLinks:
      read.type === "read"
        ? read.book.citations
        : ({ type: "not_stored" } as const),
  });
};

type ImportedRevision = {
  safeDb: CommitHandlerArgs["safeDb"];
  organizationId: SafeId<"organization">;
  user: CommitHandlerArgs["user"];
  manifest: ImportCommitManifest;
  workId: SafeId<"libraryWork">;
  editionId: SafeId<"libraryEdition">;
  revisionId: SafeId<"libraryRevision">;
  /** The revision readers see, which this one replaces. */
  activeRevisionId: SafeId<"libraryRevision"> | null;
  keptParts: readonly ListedRevisionFile[];
  addedParts: readonly PreparedImportPart[];
  /** The kept files and the added ones, in reading order. */
  parts: readonly MultiPartRevisionInput[];
  lawReaders: LawReaders;
  workPrimaryActEli: string | null;
  recordAuditEvent: CommitHandlerArgs["recordAuditEvent"];
};

/** A stored revision, with its text or with the reason it has none. */
type ReadImport =
  | { type: "read"; book: ProcessedLibraryRevision }
  | { type: "unreadable"; message: string };

type ReadImportResult = Result<ReadImport, HandlerError | SafeDbError>;

const refuseSuperseded = (superseded: LibraryRevisionSupersededError) =>
  new HandlerError({
    status: 409,
    code: LIBRARY_EDITION_CHANGED_CODE,
    message: `${superseded.message} Try again.`,
    cause: superseded,
  });

/**
 * Adds files to a book people read already. The files are read first, and all
 * of it is stored in one transaction, so a book that changed meanwhile refuses
 * them before a row is written. A file that cannot be read is stored without
 * its text.
 */
const addFilesToEdition = async (
  revision: ImportedRevision,
): Promise<ReadImportResult> => {
  const {
    safeDb,
    organizationId,
    editionId,
    revisionId,
    activeRevisionId,
    addedParts,
    parts,
    lawReaders,
    recordAuditEvent,
  } = revision;
  const processingMode = await safeDb(
    async (tx) => await libraryProcessingMode(tx, organizationId),
  );
  if (Result.isError(processingMode)) {
    return processingMode;
  }
  const assembled = await assembleLibraryBook({
    parts,
    processingMode: processingMode.value,
  });
  const stored = await storeImportParts({
    safeDb,
    organizationId,
    editionId,
    parts: addedParts,
  });
  if (Result.isError(stored)) {
    return stored;
  }

  const written = await safeDb(async (tx) => {
    await lockLibrarySourcePublication(
      tx,
      organizationId,
      stored.value.flatMap((part) => part.stored.intentIds),
    );
    if (
      await isLibraryRevisionSuperseded({
        tx,
        organizationId,
        editionId,
        replacesRevisionId: activeRevisionId,
      })
    ) {
      return "superseded" as const;
    }
    await recordImportedRevision({ tx, revision, addedParts: stored.value });
    await recordRevisionParseStart({ tx, organizationId, revisionId });
    if (Result.isError(assembled)) {
      const { errorCode, errorMessage } = assembled.error;
      await recordRevisionParseFailure({
        tx,
        organizationId,
        revisionId,
        errorCode,
        errorMessage,
      });
      return "written" as const;
    }
    await writeAssembledBook({
      tx,
      organizationId,
      editionId,
      revisionId,
      book: assembled.value,
      recordAuditEvent,
    });
    return "written" as const;
  });
  if (Result.isError(written) || written.value === "superseded") {
    await giveBackImportParts({ safeDb, organizationId, parts: stored.value });
    return Result.isError(written)
      ? written
      : Result.err(refuseSuperseded(supersededLibraryRevision()));
  }
  if (Result.isError(assembled)) {
    return Result.ok({
      type: "unreadable",
      message: assembled.error.error.message,
    });
  }
  return Result.ok({
    type: "read",
    book: await storeBookCitations({
      safeDb,
      organizationId,
      editionId,
      revisionId,
      book: assembled.value,
      lawReaders,
      caseLawExtractor: libraryCaseLawExtractor,
      recordAuditEvent,
    }),
  });
};

/** Stores a new edition, which is shown as being read until its text is. */
const createImportedEdition = async (
  revision: ImportedRevision,
): Promise<ReadImportResult> => {
  const {
    safeDb,
    organizationId,
    editionId,
    revisionId,
    activeRevisionId,
    addedParts,
    parts,
    lawReaders,
    recordAuditEvent,
  } = revision;
  const stored = await storeImportParts({
    safeDb,
    organizationId,
    editionId,
    parts: addedParts,
  });
  if (Result.isError(stored)) {
    return stored;
  }
  const processingMode = await safeDb(async (tx) => {
    await lockLibrarySourcePublication(
      tx,
      organizationId,
      stored.value.flatMap((part) => part.stored.intentIds),
    );
    await recordImportedRevision({ tx, revision, addedParts: stored.value });
    return await libraryProcessingMode(tx, organizationId);
  });
  if (Result.isError(processingMode)) {
    await giveBackImportParts({ safeDb, organizationId, parts: stored.value });
    return processingMode;
  }
  const assembled = await assembleMultiPartLibraryRevision({
    safeDb,
    organizationId,
    editionId,
    revisionId,
    replacesRevisionId: activeRevisionId,
    parts,
    processingMode: processingMode.value,
    lawReaders,
    caseLawExtractor: libraryCaseLawExtractor,
    recordAuditEvent,
  });
  if (Result.isOk(assembled)) {
    return Result.ok({ type: "read", book: assembled.value });
  }
  if (isTransientDocxParserError(assembled.error.cause)) {
    return Result.err(
      new HandlerError({
        status: 503,
        code: SERVICE_BUSY_CODE,
        message: "Service is busy; please retry shortly.",
        cause: assembled.error,
      }),
    );
  }
  return LibraryRevisionSupersededError.is(assembled.error)
    ? Result.err(refuseSuperseded(assembled.error))
    : Result.ok({ type: "unreadable", message: assembled.error.message });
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

type RecordImportOptions = {
  tx: Transaction;
  revision: ImportedRevision;
  addedParts: readonly StoredImportPart[];
};

/**
 * Stores the revision with its files, which take over the stored bytes, and the
 * work and the edition when they are new.
 */
const recordImportedRevision = async ({
  tx,
  revision: {
    organizationId,
    user,
    manifest,
    workId,
    editionId,
    revisionId,
    keptParts,
    workPrimaryActEli,
    recordAuditEvent,
  },
  addedParts,
}: RecordImportOptions): Promise<void> => {
  if (manifest.mode !== "append_parts") {
    const firstPart =
      addedParts.at(0) ?? panic("Prepared library import had zero parts");
    if (manifest.mode === "new_work") {
      await tx.insert(libraryWorks).values({
        id: workId,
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
    await tx.insert(libraryEditions).values({
      id: editionId,
      organizationId,
      workId,
      editionLabel: manifest.editionLabel ?? null,
      publicationYear: manifest.publicationYear ?? null,
      publisher: manifest.publisher ?? null,
      publicationPlace: manifest.publicationPlace ?? null,
      isbn: manifest.isbn ?? null,
      primaryActEliOverride:
        manifest.mode === "new_edition"
          ? actOverrideOf(addedParts, workPrimaryActEli)
          : null,
      editorialCutoffDate: cutoffOfNewEdition(
        manifest.editorialCutoffDate,
        addedParts.map(({ derived }) => derived),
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

  await recordLibraryRevision({
    tx,
    organizationId,
    editionId,
    revisionId,
    recordAuditEvent,
    keptParts,
    addedParts: addedParts.map((part) => ({
      sourceFileId: part.sourceFileId,
      logicalPartId: part.logicalPartId,
      partLabel: part.partLabel,
      volumeLabel: part.volumeLabel,
      source: {
        objectKey: part.stored.objectKey,
        scanState: part.stored.scanState,
        sha256Hex: part.scanned.sha256Hex,
        mime: part.scanned.mimeType,
        filename: part.safeFilename,
        byteSize: part.scanned.byteSize,
        derivedMetadata: toDerivedMetadataSnapshot(part.derived),
        createdBy: user.id,
      },
    })),
  });

  await retirePublishedObjectCleanupIntentsInTransaction({
    tx,
    intentIds: addedParts.flatMap(({ stored }) => stored.intentIds),
  });

  await recordAuditEvent(tx, {
    action: AUDIT_ACTION.CREATE,
    resourceType: AUDIT_RESOURCE_TYPE.LIBRARY_EDITION,
    resourceId: editionId,
    changes: {
      imported: {
        old: null,
        new: {
          mode: manifest.mode,
          workId,
          editionId,
          revisionId,
          partCount: addedParts.length,
        },
      },
    },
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
