import { and, eq, isNull, sql } from "drizzle-orm";
import { EmptyFilter } from "drizzle-orm/relations";

import { legalFileFormat } from "@stll/api-contract/document-format";
import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";

import type { rootDb, Transaction } from "@/api/db/root";
import type { documentProcessingRuns } from "@/api/db/schema";
import {
  entities,
  entityVersions,
  extractedContent,
  fields as sourceFields,
  workspaces,
} from "@/api/db/schema";
import type { FieldContent } from "@/api/db/schema-validators";
import type { SafeId } from "@/api/lib/branded-types";
import { decryptContent } from "@/api/lib/content-encryption";
import { timestampCasToken } from "@/api/lib/db/timestamp-cas";
import { acceptedWordingOfMarkedText } from "@/api/lib/docx-review-markup";
import { chooseExtractionSource } from "@/api/lib/extraction-runs/extraction-source-owner";
import { LIMITS } from "@/api/lib/limits";
import type { AuthorizedWorkspaceIds } from "@/api/lib/workspaces/authorized-workspace-ids";

export const CITATION_PREVIEW_LIMIT = 100;

/** The columns of a citation that a reader of the document is given. */
export const CITATION_COLUMNS = {
  ordinal: true,
  kind: true,
  rawText: true,
  start: true,
  end: true,
  page: true,
  jurisdiction: true,
  eli: true,
  anchor: true,
  resolution: true,
  decisionId: true,
  legislationDocumentId: true,
} as const;

/**
 * What a text answers about its citations until they are looked up. Whoever
 * stores another text of a document stores this with it.
 */
export const UNREAD_CITATIONS = {
  citationsOutcome: "not_indexed",
  citationsBasis: null,
} as const satisfies Partial<typeof extractedContent.$inferInsert>;

/** `UNREAD_CITATIONS` for a statement written in SQL. */
export const unreadCitationsAssignments = sql`
  citations_outcome = ${UNREAD_CITATIONS.citationsOutcome},
  citations_basis = ${UNREAD_CITATIONS.citationsBasis}
`;

/** Citations are numbered from zero, so this names the first page. */
export const BEFORE_FIRST_CITATION = -1;

/**
 * READ COMMITTED gives each statement its own snapshot: a timestamp read apart
 * could name a newer extraction than the citations, and a cursor made of the
 * two would continue the wrong one. So the extraction, its exact timestamp and
 * its citations are selected in the statement that reads the document. The
 * relation joins citations at that timestamp; the encrypted text stays unread.
 */
const EXTRACTION_COLUMNS = {
  extractedAt: true,
  citationsOutcome: true,
  sourceEntityVersionId: true,
  sourceFieldId: true,
  sourceFileId: true,
  sourceSha256Hex: true,
} as const;

const EXTRACTION_TOKEN = {
  extractedAtToken: (table: {
    extractedAt: typeof extractedContent.extractedAt;
  }) => timestampCasToken(table.extractedAt),
} as const;

const CITATION_PAGE = {
  columns: { ...CITATION_COLUMNS, entityVersionId: true },
  orderBy: { ordinal: "asc" },
} as const;

/** The first page, with one row more to tell whether another follows. */
export const extractionWithCitationPreview = {
  extractedContent: {
    columns: {
      ...EXTRACTION_COLUMNS,
      charCount: true,
      unreadPages: true,
      unreadPagesExtractedAt: true,
      unreadPagesReaderVersion: true,
    },
    extras: EXTRACTION_TOKEN,
    with: {
      citations: {
        ...CITATION_PAGE,
        where: { ordinal: { gt: BEFORE_FIRST_CITATION } },
        limit: CITATION_PREVIEW_LIMIT + 1,
      },
    },
  },
} as const;

type CitationPageDocument = {
  entityId: SafeId<"entity">;
  workspaceId: SafeId<"workspace">;
  /** The ordinal the page continues after. */
  after: number;
  pageSize: number;
};

/**
 * A document with what decides whether its extraction is current, and one page
 * of the citations of that extraction, with one row more as above.
 */
export const readDocumentWithCitationPage = async (
  tx: Transaction,
  { entityId, workspaceId, after, pageSize }: CitationPageDocument,
) =>
  await tx.query.entities.findFirst({
    where: { id: { eq: entityId }, workspaceId: { eq: workspaceId } },
    columns: { kind: true },
    with: {
      extractedContent: {
        columns: EXTRACTION_COLUMNS,
        extras: EXTRACTION_TOKEN,
        with: {
          citations: {
            ...CITATION_PAGE,
            where: { ordinal: { gt: after } },
            limit: pageSize + 1,
          },
        },
      },
      currentVersion: {
        columns: { id: true, createdAt: true },
        with: {
          fields: {
            columns: { id: true, content: true },
            orderBy: { id: "asc" },
            limit: LIMITS.propertiesCount,
          },
        },
      },
      // Include tombstones so a rollback cannot make withdrawn legacy
      // extraction appear current again. This remains bounded to one row.
      versions: {
        columns: { id: true },
        orderBy: { versionNumber: "desc", id: "desc" },
        limit: 1,
      },
    },
  });

type ExtractedContentProvenance = {
  extractedAt: Date;
  sourceEntityVersionId: string | null;
  sourceFieldId: string | null;
  sourceFileId: string | null;
  sourceSha256Hex: string | null;
};

export type ExtractedContentSourceProvenance = Pick<
  ExtractedContentProvenance,
  "sourceEntityVersionId" | "sourceFieldId" | "sourceFileId" | "sourceSha256Hex"
>;

type FileFieldRow = {
  content: FieldContent | null;
  id: SafeId<"field">;
  propertyId?: SafeId<"property"> | undefined;
};

/** The field that holds the file, among fields whose stored cell may be null. */
export const findFieldOfFile = <T extends FileFieldRow>(
  fields: readonly T[],
  fileId: string,
): T | undefined =>
  fields.find(
    ({ content }) => content?.type === "file" && content.id === fileId,
  );

const findOnlyFileField = <T extends FileFieldRow>(
  fields: readonly T[],
): T | null => {
  const fileFields = fields.filter(({ content }) => content?.type === "file");
  return fileFields.length === 1 ? (fileFields.at(0) ?? null) : null;
};

export const resolveCurrentExtractionFileField = <T extends FileFieldRow>({
  currentVersionId,
  extracted,
  fields,
}: {
  currentVersionId: SafeId<"entityVersion">;
  extracted: ExtractedContentSourceProvenance | null | undefined;
  fields: readonly T[];
}): T | null => {
  if (!extracted) {
    return null;
  }

  const legacySource =
    extracted.sourceEntityVersionId === null &&
    extracted.sourceFieldId === null &&
    extracted.sourceFileId === null &&
    extracted.sourceSha256Hex === null;
  if (legacySource) {
    return findOnlyFileField(fields);
  }

  const field = fields.find(
    ({ id }) =>
      extracted.sourceEntityVersionId === currentVersionId &&
      id === extracted.sourceFieldId,
  );
  return field?.content?.type === "file" &&
    field.content.id === extracted.sourceFileId &&
    field.content.sha256Hex === extracted.sourceSha256Hex
    ? field
    : null;
};

/** Resolve the selected source even before the asynchronous extraction lands. */
export const resolveDesignatedExtractionFileField = <T extends FileFieldRow>({
  currentVersionId,
  extracted,
  fields,
  pendingSourceFieldId,
}: {
  currentVersionId: SafeId<"entityVersion">;
  extracted: ExtractedContentSourceProvenance | null | undefined;
  fields: readonly T[];
  pendingSourceFieldId?: SafeId<"field"> | undefined;
}): T | null => {
  if (extracted) {
    return resolveCurrentExtractionFileField({
      currentVersionId,
      extracted,
      fields,
    });
  }
  if (pendingSourceFieldId) {
    return fields.find(({ id }) => id === pendingSourceFieldId) ?? null;
  }
  return chooseExtractionSource(fields);
};

/**
 * Resolve the current file that live processing or direct reads may use.
 * Exact current provenance wins, including a non-first file property. While a
 * replacement version is awaiting extraction, its persisted provenance still
 * names the previous version; only a single current file is then unambiguous.
 * Same-version identity mismatches remain invalid instead of guessing.
 */
export const resolveCurrentFileSourceField = <T extends FileFieldRow>({
  currentVersionId,
  extracted,
  fields,
}: {
  currentVersionId: SafeId<"entityVersion">;
  extracted: ExtractedContentSourceProvenance | null | undefined;
  fields: readonly T[];
}): T | null => {
  if (!extracted) {
    return findOnlyFileField(fields);
  }

  const exactOrLegacySource = resolveCurrentExtractionFileField({
    currentVersionId,
    extracted,
    fields,
  });
  if (exactOrLegacySource) {
    return exactOrLegacySource;
  }

  const persistedSourceIsFromAnotherVersion =
    extracted.sourceEntityVersionId !== null &&
    extracted.sourceEntityVersionId !== currentVersionId;
  return persistedSourceIsFromAnotherVersion ? findOnlyFileField(fields) : null;
};

/**
 * Return an extracted-content projection only when it describes the current
 * immutable file source. Legacy rows predate provenance columns; accept them
 * only when the current version is still the newest version and their
 * extraction timestamp is at least as new as that version. The newest-version
 * fence prevents a deleted-version rollback from serving the withdrawn text.
 */
export const selectCurrentExtractedContent = <
  T extends ExtractedContentProvenance,
>({
  extracted,
  allowLegacy,
  currentVersionCreatedAt,
  currentVersionId,
  fields,
}: {
  extracted: T | null | undefined;
  /** False when a deleted/newer version proves the current version is a rollback. */
  allowLegacy: boolean;
  currentVersionCreatedAt: Date;
  currentVersionId: SafeId<"entityVersion">;
  fields: readonly {
    content: FieldContent | null;
    id: SafeId<"field">;
    propertyId?: SafeId<"property"> | undefined;
  }[];
}): T | null => {
  if (!extracted) {
    return null;
  }

  const legacySource =
    extracted.sourceEntityVersionId === null &&
    extracted.sourceFieldId === null &&
    extracted.sourceFileId === null &&
    extracted.sourceSha256Hex === null;
  if (legacySource) {
    return allowLegacy &&
      extracted.extractedAt >= currentVersionCreatedAt &&
      resolveCurrentExtractionFileField({
        currentVersionId,
        extracted,
        fields,
      })
      ? extracted
      : null;
  }

  return resolveCurrentExtractionFileField({
    currentVersionId,
    extracted,
    fields,
  })
    ? extracted
    : null;
};

type LoadCurrentExtractedContentsOptions = {
  entityIds: SafeId<"entity">[];
  organizationId: SafeId<"organization">;
  workspaceIds: AuthorizedWorkspaceIds;
};

type RlsCurrentContentDb = Pick<Transaction, "query" | "rollback">;

export type SystemSweep =
  | "search-indexing"
  | "deadline-scout"
  | "document-naming"
  | "document-structure"
  | "document-description";

const resolveCurrentExtractedRowsFromDatabase = async (
  database: Pick<typeof rootDb, "query">,
  {
    entityIds,
    organizationId,
    workspaceIds,
  }: Omit<LoadCurrentExtractedContentsOptions, "workspaceIds"> & {
    workspaceIds: readonly SafeId<"workspace">[] | null;
  },
) => {
  if (entityIds.length === 0 || workspaceIds?.length === 0) {
    return [];
  }
  const rows = await database.query.extractedContent.findMany({
    where: {
      entityId: { in: entityIds },
      organizationId: { eq: organizationId },
      workspaceId: workspaceIds ? { in: [...workspaceIds] } : EmptyFilter,
    },
    columns: {
      entityId: true,
      workspaceId: true,
      ciphertext: true,
      iv: true,
      unreadPages: true,
      unreadPagesExtractedAt: true,
      unreadPagesReaderVersion: true,
      charCount: true,
      language: true,
      extractedAt: true,
      sourceEntityVersionId: true,
      sourceFieldId: true,
      sourceFileId: true,
      sourceSha256Hex: true,
      ocrRunId: true,
    },
    with: {
      entity: {
        columns: { name: true, workspaceId: true },
        with: {
          workspace: { columns: { status: true } },
          currentVersion: {
            columns: { id: true, createdAt: true, deletedAt: true },
            with: {
              fields: {
                columns: { id: true, content: true },
                limit: LIMITS.propertiesCount,
              },
            },
          },
          versions: {
            columns: { id: true },
            orderBy: { versionNumber: "desc", id: "desc" },
            limit: 1,
          },
        },
      },
    },
    limit: entityIds.length,
  });
  return rows.flatMap((row) => {
    const entity = row.entity;
    const version = entity?.currentVersion;
    if (
      !entity ||
      !version ||
      version.deletedAt !== null ||
      entity.workspace?.status === WORKSPACE_STATUS.deleting
    ) {
      return [];
    }
    const current = selectCurrentExtractedContent({
      extracted: row,
      allowLegacy: entity.versions.at(0)?.id === version.id,
      currentVersionCreatedAt: version.createdAt,
      currentVersionId: version.id,
      fields: version.fields,
    });
    if (!current) {
      return [];
    }
    const sourceField = resolveCurrentExtractionFileField({
      currentVersionId: version.id,
      extracted: current,
      fields: version.fields,
    });
    if (!sourceField) {
      return [];
    }
    // The version this row was resolved against, legacy rows included, so a
    // caller can fence its own earlier snapshot to the same version.
    return [
      {
        ...current,
        currentVersionId: version.id,
        sourceFieldId: sourceField.id,
        // The file the text was extracted from, so a reader knows which
        // viewer can show a passage of it.
        sourceMimeType:
          sourceField.content.type === "file"
            ? sourceField.content.mimeType
            : null,
        legalFormat:
          sourceField.content.type === "file"
            ? legalFileFormat(
                sourceField.content.mimeType,
                sourceField.content.fileName,
              )
            : undefined,
        name: entity.name,
      },
    ];
  });
};

const loadCurrentExtractedContentsFromDatabase = async (
  database: Pick<typeof rootDb, "query">,
  options: Omit<LoadCurrentExtractedContentsOptions, "workspaceIds"> & {
    workspaceIds: readonly SafeId<"workspace">[] | null;
  },
) =>
  await Promise.all(
    (await resolveCurrentExtractedRowsFromDatabase(database, options)).map(
      async ({ ciphertext, iv, ...provenance }) => ({
        ...provenance,
        text: await decryptContent(options.organizationId, ciphertext, iv),
      }),
    ),
  );

/**
 * The current source of each readable document, without its text: callers
 * that only need availability or provenance never decrypt.
 */
export const loadCurrentExtractedSources = async (
  database: RlsCurrentContentDb,
  options: LoadCurrentExtractedContentsOptions,
) =>
  (await resolveCurrentExtractedRowsFromDatabase(database, options)).map(
    ({ ciphertext, iv, ...provenance }) => provenance,
  );

/** Registered legal readers can open the live source before its first text projection exists. */
export const loadAgentDocumentSources = async (
  database: RlsCurrentContentDb,
  options: LoadCurrentExtractedContentsOptions,
) => {
  const projected = (await loadCurrentExtractedSources(database, options)).map(
    (row) => ({
      entityId: row.entityId,
      name: row.name,
      sourceFieldId: row.sourceFieldId,
      workspaceId: row.workspaceId,
      currentVersionId: row.currentVersionId,
      legalFormat: row.legalFormat,
    }),
  );
  const found = new Set(projected.map(({ entityId }) => entityId));
  const missing = options.entityIds.filter((id) => !found.has(id));
  if (!missing.length || !options.workspaceIds.length) {
    return projected;
  }
  const rows = await database.query.entities.findMany({
    where: {
      id: { in: missing },
      workspaceId: { in: [...options.workspaceIds] },
    },
    columns: { id: true, name: true, workspaceId: true },
    with: {
      workspace: { columns: { organizationId: true, status: true } },
      extractedContent: {
        columns: {
          sourceEntityVersionId: true,
          sourceFileId: true,
          sourceFieldId: true,
          sourceSha256Hex: true,
        },
      },
      currentVersion: {
        columns: { id: true, deletedAt: true },
        with: {
          fields: {
            columns: { id: true, content: true },
            limit: LIMITS.propertiesCount,
          },
        },
      },
    },
    limit: missing.length,
  });
  for (const {
    id,
    name,
    workspaceId,
    workspace,
    extractedContent: extracted,
    currentVersion,
  } of rows) {
    if (
      workspace?.organizationId !== options.organizationId ||
      workspace.status === WORKSPACE_STATUS.deleting ||
      !currentVersion ||
      currentVersion.deletedAt !== null
    ) {
      continue;
    }
    const file = resolveCurrentFileSourceField({
      currentVersionId: currentVersion.id,
      extracted,
      fields: currentVersion.fields,
    });
    if (file?.content.type !== "file") {
      continue;
    }
    const format = legalFileFormat(
      file.content.mimeType,
      file.content.fileName,
    );
    if (format) {
      projected.push({
        entityId: id,
        name,
        sourceFieldId: file.id,
        workspaceId,
        currentVersionId: currentVersion.id,
        legalFormat: format,
      });
    }
  }
  return projected;
};

/** Files read without a DOCX in them: not so an e-mail, whose attachments count. */
const neverHeldReviewTags = (mimeType: string | null): boolean =>
  mimeType !== null &&
  (mimeType === PDF_MIME_TYPE || mimeType.startsWith("text/"));

/**
 * The stored text of each readable document in its accepted wording. A row
 * without the file it was read from was stored before sources were recorded,
 * and only such a row can hold review tags: in every other text they are the
 * document's own words.
 */
export const loadCurrentExtractedContents = async (
  database: RlsCurrentContentDb,
  options: LoadCurrentExtractedContentsOptions,
) =>
  (await loadCurrentExtractedContentsFromDatabase(database, options)).map(
    (row) =>
      row.sourceFileId === null && !neverHeldReviewTags(row.sourceMimeType)
        ? { ...row, text: acceptedWordingOfMarkedText(row.text) }
        : row,
  );

/**
 * Organization-wide search indexing is a system projection, not a request
 * read. Its text is the stored one: search and citation positions rest on it.
 */
export const loadCurrentExtractedContentsForSearchIndex = async (
  database: Pick<typeof rootDb, "query">,
  sweep: Extract<SystemSweep, "search-indexing">,
  {
    entityIds,
    organizationId,
  }: Omit<LoadCurrentExtractedContentsOptions, "workspaceIds">,
) => {
  sweep satisfies "search-indexing";
  return (
    await loadCurrentExtractedContentsFromDatabase(database, {
      entityIds,
      organizationId,
      workspaceIds: null,
    })
  ).map(({ entityId, language, text }) => ({ entityId, language, text }));
};

type CurrentExtractionReadDb = Pick<Transaction, "select" | "rollback">;
type SystemExtractionReadDb = Pick<typeof rootDb, "select">;

type LoadCurrentOcrExportOptions = {
  authorizedWorkspaceIds: AuthorizedWorkspaceIds;
  db: CurrentExtractionReadDb;
  fieldId: SafeId<"field">;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
};

export const loadCurrentOcrExport = async ({
  authorizedWorkspaceIds,
  db,
  fieldId,
  organizationId,
  workspaceId,
}: LoadCurrentOcrExportOptions) => {
  if (!authorizedWorkspaceIds.includes(workspaceId)) {
    return null;
  }
  const rows = await db
    .select({
      ciphertext: extractedContent.ciphertext,
      entityId: entities.id,
      content: sourceFields.content,
      iv: extractedContent.iv,
      ocrRunId: extractedContent.ocrRunId,
      sourceFileId: extractedContent.sourceFileId,
      sourceSha256Hex: extractedContent.sourceSha256Hex,
    })
    .from(extractedContent)
    .innerJoin(
      entities,
      and(
        eq(entities.id, extractedContent.entityId),
        eq(entities.workspaceId, workspaceId),
        eq(entities.currentVersionId, extractedContent.sourceEntityVersionId),
      ),
    )
    .innerJoin(
      entityVersions,
      and(
        eq(entityVersions.id, extractedContent.sourceEntityVersionId),
        eq(entityVersions.entityId, entities.id),
        eq(entityVersions.workspaceId, workspaceId),
        isNull(entityVersions.deletedAt),
      ),
    )
    .innerJoin(
      sourceFields,
      and(
        eq(sourceFields.id, fieldId),
        eq(sourceFields.id, extractedContent.sourceFieldId),
        eq(sourceFields.entityVersionId, entityVersions.id),
        eq(sourceFields.workspaceId, workspaceId),
      ),
    )
    .where(
      and(
        eq(extractedContent.organizationId, organizationId),
        eq(extractedContent.workspaceId, workspaceId),
      ),
    )
    .limit(1);
  const row = rows.at(0);
  if (
    !row ||
    row.content.type !== "file" ||
    row.content.id !== row.sourceFileId ||
    row.content.sha256Hex !== row.sourceSha256Hex
  ) {
    return null;
  }
  const { ciphertext, iv, ...metadata } = row;
  return {
    ...metadata,
    // Only the text export decrypts; the PDF export needs the metadata alone.
    readText: async () => await decryptContent(organizationId, ciphertext, iv),
  };
};

type DeadlineSourceRun = typeof documentProcessingRuns.$inferSelect;

const currentSourceWhere = (run: DeadlineSourceRun) =>
  and(
    eq(extractedContent.entityId, run.entityId),
    eq(extractedContent.organizationId, run.organizationId),
    eq(extractedContent.workspaceId, run.workspaceId),
    eq(extractedContent.sourceEntityVersionId, run.entityVersionId),
    eq(extractedContent.sourceFieldId, run.fieldId),
    eq(extractedContent.sourceFileId, run.sourceFileId),
    eq(extractedContent.sourceSha256Hex, run.sourceSha256Hex),
    run.kind === "ocr"
      ? eq(extractedContent.ocrRunId, run.id)
      : isNull(extractedContent.ocrRunId),
    eq(entities.currentVersionId, run.entityVersionId),
    eq(workspaces.status, WORKSPACE_STATUS.active),
  );

export const loadCurrentDeadlineSourceReader = async (
  db: SystemExtractionReadDb,
  sweep: Extract<SystemSweep, "deadline-scout" | "document-naming">,
  run: DeadlineSourceRun,
) => {
  sweep satisfies "deadline-scout" | "document-naming";
  const rows = await db
    .select({
      ciphertext: extractedContent.ciphertext,
      entityName: entities.name,
      iv: extractedContent.iv,
    })
    .from(extractedContent)
    .innerJoin(
      entities,
      and(
        eq(entities.id, extractedContent.entityId),
        eq(entities.workspaceId, extractedContent.workspaceId),
      ),
    )
    .innerJoin(
      workspaces,
      and(
        eq(workspaces.id, extractedContent.workspaceId),
        eq(workspaces.organizationId, extractedContent.organizationId),
      ),
    )
    .where(currentSourceWhere(run))
    .limit(1);
  const source = rows.at(0);
  if (!source) {
    return null;
  }
  const { ciphertext, iv, ...metadata } = source;
  return {
    ...metadata,
    // Decryption may reach an external key provider. Callers that hold a
    // database transaction can close it before performing that I/O.
    readText: async () =>
      await decryptContent(run.organizationId, ciphertext, iv),
  };
};

/**
 * The stored text and OCR page payload of exactly one processed source, for
 * the structure or description run that describes it. Null when no
 * projection holds that source. Decrypting each part is a separate call, so a caller reads only
 * what it needs.
 */
export const loadStructureSourceProjection = async (
  db: SystemExtractionReadDb,
  sweep: Extract<SystemSweep, "document-structure" | "document-description">,
  run: Pick<
    DeadlineSourceRun,
    | "entityId"
    | "entityVersionId"
    | "fieldId"
    | "organizationId"
    | "sourceFileId"
    | "sourceSha256Hex"
    | "workspaceId"
  >,
) => {
  sweep satisfies "document-structure" | "document-description";
  const rows = await db
    .select({
      ciphertext: extractedContent.ciphertext,
      iv: extractedContent.iv,
      ocrPayloadCiphertext: extractedContent.ocrPayloadCiphertext,
      ocrPayloadIv: extractedContent.ocrPayloadIv,
    })
    .from(extractedContent)
    .where(
      and(
        eq(extractedContent.entityId, run.entityId),
        eq(extractedContent.organizationId, run.organizationId),
        eq(extractedContent.workspaceId, run.workspaceId),
        eq(extractedContent.sourceEntityVersionId, run.entityVersionId),
        eq(extractedContent.sourceFieldId, run.fieldId),
        eq(extractedContent.sourceFileId, run.sourceFileId),
        eq(extractedContent.sourceSha256Hex, run.sourceSha256Hex),
      ),
    )
    .limit(1);
  const row = rows.at(0);
  if (!row) {
    return null;
  }
  const { ciphertext, iv, ocrPayloadCiphertext, ocrPayloadIv } = row;
  return {
    readText: async () =>
      await decryptContent(run.organizationId, ciphertext, iv),
    readOcrPayload:
      ocrPayloadCiphertext === null || ocrPayloadIv === null
        ? null
        : async () =>
            await decryptContent(
              run.organizationId,
              ocrPayloadCiphertext,
              ocrPayloadIv,
            ),
  };
};

export const loadCurrentDeadlineSource = async (
  db: SystemExtractionReadDb,
  sweep: Extract<SystemSweep, "deadline-scout">,
  run: DeadlineSourceRun,
) => {
  const source = await loadCurrentDeadlineSourceReader(db, sweep, run);
  return source
    ? { entityName: source.entityName, text: await source.readText() }
    : null;
};

export const isCurrentDeadlineSource = async (
  db: CurrentExtractionReadDb,
  run: DeadlineSourceRun,
) => {
  const current = await db
    .select({ entityId: extractedContent.entityId })
    .from(extractedContent)
    .innerJoin(
      entities,
      and(
        eq(entities.id, extractedContent.entityId),
        eq(entities.workspaceId, extractedContent.workspaceId),
      ),
    )
    .innerJoin(
      workspaces,
      and(
        eq(workspaces.id, extractedContent.workspaceId),
        eq(workspaces.organizationId, extractedContent.organizationId),
      ),
    )
    .where(currentSourceWhere(run))
    .limit(1);
  return current.length === 1;
};
