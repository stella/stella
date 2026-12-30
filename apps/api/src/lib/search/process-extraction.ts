import { panic, Result } from "better-result";
/** Durable native extraction request and worker-side execution. */
import { and, eq, sql } from "drizzle-orm";

import { MAILBOX_FILE_FORMATS } from "@stll/api-contract/legal-file-formats";
import { DOCX_MIME_TYPE, PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { pushEach } from "@stll/collections";
import { chunk as chunkItems } from "@stll/concurrency/chunk";

import { rootDb } from "@/api/db/root";
import type { Transaction } from "@/api/db/root";
import {
  documentProcessingRuns,
  extractedContent,
  SCOPED_NATIVE_EXTRACTION_ENQUEUE,
} from "@/api/db/schema";
import type { FieldContent } from "@/api/db/schema-validators";
import { captureError } from "@/api/lib/analytics/capture";
import type { SafeId } from "@/api/lib/branded-types";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import { encryptContent } from "@/api/lib/content-encryption";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import { executedRows } from "@/api/lib/db/executed-rows";
import { lockForWrite } from "@/api/lib/db/lock-for-write";
import { unreadCitationsAssignments } from "@/api/lib/document-content-provenance";
import { requestAutomaticDocumentOcr } from "@/api/lib/document-processing-automatic-request";
import { DOCUMENT_NATIVE_EXTRACTION_PROCESSOR_VERSION } from "@/api/lib/document-processing-contract";
import {
  enqueueDocumentDescriptionRun,
  enqueueDocumentProcessingRun,
} from "@/api/lib/document-processing-enqueue";
import { readDocxDeclaredSourceLanguage } from "@/api/lib/document-translation/docx-language";
import { recordEntityVersionDetectedLanguage } from "@/api/lib/document-translation/version-language";
import { censusDocumentDescriptionPage } from "@/api/lib/document-understanding/description-census";
import {
  composeDocumentStructure,
  fileReading,
} from "@/api/lib/document-understanding/layers";
import { recordNativeDocumentStructure } from "@/api/lib/document-understanding/native-structure";
import { recordDocumentStructure } from "@/api/lib/document-understanding/record-structure";
import {
  type DescriptionRunRequest,
  requestDocumentDescriptionRuns,
} from "@/api/lib/document-understanding/request-description";
import { withRunSource } from "@/api/lib/document-understanding/run-source";
import { enqueueUploadedMailFiling } from "@/api/lib/email/inbound/upload-enqueue";
import type { ExtractionWorkerError } from "@/api/lib/errors/tagged-errors";
import { createFileKey, type FileKey } from "@/api/lib/file-key";
import { readTenantStoredFile } from "@/api/lib/file-scan/stored-file";
import { readTenantMailboxText } from "@/api/lib/files/mailbox-stream-text";
import { readZipNameCodePage } from "@/api/lib/files/organization-zip-name-code-page";
import { recordPdfHiddenTextCheck } from "@/api/lib/files/record-pdf-hidden-text-check";
import type { ModelPdfCheck } from "@/api/lib/files/visible-pdf";
import type { ZipNameCodePage } from "@/api/lib/files/zip-name-code-page";
import { LIMITS } from "@/api/lib/limits";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import type { S3SigningScope } from "@/api/lib/s3-presign";
import { restoreManualOcrRunAfterProjectionLoss } from "@/api/lib/search/document-processing-manual-ocr-restore";
import {
  extractFileTextResult,
  readDocumentStructureResult,
  resolveExtractionMimeType,
} from "@/api/lib/search/extract-content";
import { canExtractMimeType } from "@/api/lib/search/extractable-mime-types";
import { getSearchMaintenance } from "@/api/lib/search/provider";
import {
  findExtractionFileField,
  findExtractionFileFieldRow,
} from "@/api/lib/search/types";
import {
  currentReaderMark,
  keepsStoredText,
  unreadPagesColumns,
  unreadPagesMarkOf,
  unreadPagesSelection,
} from "@/api/lib/search/unread-pages";
import { recordNearDuplicateSignature } from "@/api/lib/uploads/near-duplicates/record-signature";
import { withTimeout } from "@/api/lib/with-timeout";

type ExtractionSource = {
  fileId: string;
  storageMimeType: string;
  extractionMimeType: string;
};

/**
 * Choose which S3 object to extract text from.
 *
 * The original file wins whenever a parser handles its format
 * directly. Going through the Gotenberg PDF derivative instead
 * would read text off a paginated rendering: spreadsheet columns
 * are scaled to fit a page and anything past the last fitted
 * column never reaches the PDF at all.
 *
 * Formats with no direct parser (images, HTML, iWork) still fall
 * back to the PDF copy, which is the only text layer they have.
 */
export const pickExtractionSource = (
  fileField: Extract<FieldContent, { type: "file" }>,
): ExtractionSource => {
  const extractionMimeType = resolveExtractionMimeType({
    fileName: fileField.fileName,
    mimeType: fileField.mimeType,
  });

  if (!canExtractMimeType(extractionMimeType) && fileField.pdfFileId) {
    return {
      fileId: fileField.pdfFileId,
      storageMimeType: PDF_MIME_TYPE,
      extractionMimeType: PDF_MIME_TYPE,
    };
  }

  return {
    fileId: fileField.id,
    storageMimeType: fileField.mimeType,
    extractionMimeType,
  };
};

export const requiresDurableNativeExtraction = (
  fileField: Extract<FieldContent, { type: "file" }>,
): boolean => {
  if (fileField.encrypted) {
    return false;
  }

  // A parser reads the original bytes (`pickExtractionSource`), so it never
  // waits for the PDF preview: a failed conversion would otherwise leave the
  // body out of search for good. Formats with no parser have the rendered
  // PDF as their only text layer, so they become extractable once it exists.
  return (
    canExtractMimeType(
      resolveExtractionMimeType({
        fileName: fileField.fileName,
        mimeType: fileField.mimeType,
      }),
    ) || fileField.pdfFileId !== null
  );
};

/**
 * Which mechanism owns extracting an entity's searchable content.
 *
 * Every committed entity is also marked for an immediate name projection.
 * `durable-extraction` owns only extracted content and later rebuilds the same
 * idempotent, compare-and-set protected projection. Either writer may finish
 * first without removing extracted text or creating another search row.
 *
 * `processExtraction` reads this to pick its own branch, so a caller that
 * splits its entities by owner cannot drift from what extraction actually
 * does with them.
 */
export const SEARCH_INDEX_OWNER = {
  durableExtraction: "durable-extraction",
  searchMark: "search-mark",
} as const;

export type SearchIndexOwner =
  (typeof SEARCH_INDEX_OWNER)[keyof typeof SEARCH_INDEX_OWNER];

/**
 * `fields` must arrive in the same stable order `findExtractionFileField`
 * requires: ascending field id, which is ascending creation order.
 */
export const searchIndexOwnerForFields = (
  fields: readonly {
    content: FieldContent;
    propertyId?: SafeId<"property"> | undefined;
  }[],
  filePropertyId?: SafeId<"property">,
): SearchIndexOwner => {
  const fileField = findExtractionFileField(fields, filePropertyId);
  return fileField && requiresDurableNativeExtraction(fileField)
    ? SEARCH_INDEX_OWNER.durableExtraction
    : SEARCH_INDEX_OWNER.searchMark;
};

type NativeExtractionProjectionOptions = {
  charCount: number;
  ciphertext: Buffer;
  entityId: SafeId<"entity">;
  entityVersionId: SafeId<"entityVersion">;
  fieldId: SafeId<"field">;
  iv: Buffer;
  organizationId: SafeId<"organization">;
  sourceFileId: string;
  sourceSha256Hex: string;
  /** Null for a text that has no pages to mark. */
  unreadPages: readonly number[] | null;
  workspaceId: SafeId<"workspace">;
};

export type NativeExtractionProjectionOutcome =
  "persisted" | "preserved" | "source_cancelled";

export const persistNativeExtractionProjection = async (
  {
    charCount,
    ciphertext,
    entityId,
    entityVersionId,
    fieldId,
    iv,
    organizationId,
    sourceFileId,
    sourceSha256Hex,
    unreadPages,
    workspaceId,
  }: NativeExtractionProjectionOptions,
  database: Pick<typeof rootDb, "transaction">,
): Promise<NativeExtractionProjectionOutcome> =>
  await database.transaction(async (tx) => {
    const parents = await lockForWrite(tx, {
      organizationIds: [organizationId],
      workspaceIds: [workspaceId],
    });
    if (
      !parents.organizationIds.has(organizationId) ||
      !parents.workspaceIds.has(workspaceId)
    ) {
      return "source_cancelled";
    }
    // The entity lock also serializes with manual OCR requests and projections.
    // Keeping the conditional write in the next statement gives it a fresh
    // READ COMMITTED snapshot after any lock waiter ahead of us commits.
    const lockedSources = await tx.execute(sql`
        SELECT e.id AS "entityId"
        FROM entities e
        INNER JOIN fields f
          ON f.id = ${fieldId}
          AND f.workspace_id = ${workspaceId}
          AND f.entity_version_id = ${entityVersionId}
        WHERE e.id = ${entityId}
          AND e.workspace_id = ${workspaceId}
          AND e.current_version_id = ${entityVersionId}
          AND f.content->>'type' = 'file'
          AND f.content->>'id' = ${sourceFileId}
          AND f.content->>'sha256Hex' = ${sourceSha256Hex}
        FOR UPDATE OF e
      `);
    if (executedRows(lockedSources).length === 0) {
      return "source_cancelled";
    }

    // Every writer of the text holds the entity lock taken above.
    const [stored] = await tx
      .select({
        charCount: extractedContent.charCount,
        ocrRunId: extractedContent.ocrRunId,
        ...unreadPagesSelection,
      })
      .from(extractedContent)
      .where(
        and(
          eq(extractedContent.entityId, entityId),
          eq(extractedContent.organizationId, organizationId),
          eq(extractedContent.workspaceId, workspaceId),
          eq(extractedContent.sourceFieldId, fieldId),
          eq(extractedContent.sourceFileId, sourceFileId),
          eq(extractedContent.sourceSha256Hex, sourceSha256Hex),
        ),
      )
      .limit(1);
    const mark = currentReaderMark(unreadPages);
    if (
      stored &&
      keepsStoredText(
        {
          charCount: stored.charCount,
          isRecognized: stored.ocrRunId !== null,
          mark: unreadPagesMarkOf(stored),
        },
        { charCount, mark },
      )
    ) {
      return "preserved";
    }

    const columns = unreadPagesColumns(mark);
    // sql-perf-allow: index document_processing_runs_workspace_entity_created_idx for one entity/version and LIMIT 1
    const persisted = await tx.execute(sql`
        WITH manual_projection_ownership AS MATERIALIZED (
          SELECT 1
          FROM document_processing_runs manual_run
          WHERE manual_run.organization_id = ${organizationId}
            AND manual_run.workspace_id = ${workspaceId}
            AND manual_run.entity_id = ${entityId}
            AND manual_run.entity_version_id = ${entityVersionId}
            AND manual_run.kind = 'ocr'
            AND manual_run.request_source = 'manual'
            AND (
              manual_run.status IN ('queued', 'running')
              OR (
                (
                  manual_run.status = 'succeeded'
                  OR (
                    manual_run.status = 'failed'
                    AND manual_run.error_code = 'search_index_failed'
                  )
                )
                AND EXISTS (
                  SELECT 1
                  FROM extracted_content selected_projection
                  WHERE selected_projection.organization_id = ${organizationId}
                    AND selected_projection.workspace_id = ${workspaceId}
                    AND selected_projection.entity_id = ${entityId}
                    AND selected_projection.source_entity_version_id = manual_run.entity_version_id
                    AND selected_projection.source_field_id = manual_run.field_id
                    AND selected_projection.source_file_id = manual_run.source_file_id
                    AND selected_projection.source_sha256_hex = manual_run.source_sha256_hex
                )
              )
            )
          LIMIT 1
        )
        INSERT INTO extracted_content (
          entity_id, organization_id, workspace_id,
          source_entity_version_id, source_field_id,
          source_file_id, source_sha256_hex,
          ciphertext, iv, char_count, language, extracted_at,
          unread_pages, unread_pages_extracted_at, unread_pages_reader_version
        )
        SELECT
          ${entityId}, ${organizationId}, ${workspaceId},
          ${entityVersionId}, ${fieldId},
          ${sourceFileId}, ${sourceSha256Hex},
          ${ciphertext}, ${iv}, ${charCount}, NULL, now(),
          ${sql.param(columns.unreadPages, extractedContent.unreadPages)}::integer[],
          now(), ${columns.unreadPagesReaderVersion}::integer
        FROM entities e
        INNER JOIN fields f
          ON f.id = ${fieldId}
          AND f.workspace_id = ${workspaceId}
          AND f.entity_version_id = ${entityVersionId}
        WHERE e.id = ${entityId}
          AND e.workspace_id = ${workspaceId}
          AND e.current_version_id = ${entityVersionId}
          AND f.content->>'type' = 'file'
          AND f.content->>'id' = ${sourceFileId}
          AND f.content->>'sha256Hex' = ${sourceSha256Hex}
          AND NOT EXISTS (SELECT 1 FROM manual_projection_ownership)
        ON CONFLICT (entity_id) DO UPDATE SET
          organization_id = EXCLUDED.organization_id,
          workspace_id = EXCLUDED.workspace_id,
          source_entity_version_id = EXCLUDED.source_entity_version_id,
          source_field_id = EXCLUDED.source_field_id,
          source_file_id = EXCLUDED.source_file_id,
          source_sha256_hex = EXCLUDED.source_sha256_hex,
          ocr_run_id = NULL,
          ocr_processor_version = NULL,
          ocr_payload_ciphertext = NULL,
          ocr_payload_iv = NULL,
          ciphertext = EXCLUDED.ciphertext,
          iv = EXCLUDED.iv,
          char_count = EXCLUDED.char_count,
          language = EXCLUDED.language,
          ${unreadCitationsAssignments},
          extracted_at = EXCLUDED.extracted_at,
          unread_pages = EXCLUDED.unread_pages,
          unread_pages_extracted_at = EXCLUDED.unread_pages_extracted_at,
          unread_pages_reader_version = EXCLUDED.unread_pages_reader_version
        WHERE NOT EXISTS (SELECT 1 FROM manual_projection_ownership)
        RETURNING entity_id AS "entityId"
      `);
    return executedRows(persisted).length === 0 ? "preserved" : "persisted";
  });

type NativeExtractionRun = Pick<
  typeof documentProcessingRuns.$inferSelect,
  | "entityId"
  | "entityVersionId"
  | "fieldId"
  | "organizationId"
  | "sourceFileId"
  | "sourceSha256Hex"
  | "workspaceId"
>;

/**
 * The worker's connection. Every database-backed step of one extraction
 * (projection, language stamp, OCR request and restore) runs on it, so none
 * of them reaches for a connection of its own.
 */
export type NativeExtractionDatabase = Pick<
  typeof rootDb,
  "query" | "transaction" | "update"
>;

type RecordDocxVersionLanguageOptions = {
  buffer: ArrayBuffer;
  database: NativeExtractionDatabase;
  extractionMimeType: string;
  recordLanguage: ExecuteNativeExtractionDependencies["recordLanguage"];
  run: NativeExtractionRun;
  text: string | null;
};

/**
 * Stamp the DOCX-declared document language on the version this run just
 * indexed.
 *
 * Every path that creates a file version enqueues a native extraction, so
 * this one hook covers upload, desktop edit, folio publish, copy and
 * translation output alike -- no per-call-site discipline, and no second
 * download: the bytes are already here for extraction. Passing the extracted
 * text lets the declaration reader weight the styles that the document
 * actually uses. Telemetry-only on failure: a document whose language cannot
 * be read is still a fully indexed document.
 */
const recordDocxVersionLanguage = async ({
  buffer,
  database,
  extractionMimeType,
  recordLanguage,
  run,
  text,
}: RecordDocxVersionLanguageOptions): Promise<void> => {
  if (extractionMimeType !== DOCX_MIME_TYPE) {
    return;
  }
  const recorded = await Result.tryPromise({
    try: async () => {
      const language = await readDocxDeclaredSourceLanguage(buffer, {
        ...(text === null ? {} : { text }),
      });
      if (language === null) {
        return;
      }
      await recordLanguage(database, {
        entityId: run.entityId,
        entityVersionId: run.entityVersionId,
        workspaceId: run.workspaceId,
        language,
      });
    },
    catch: (cause) => cause,
  });
  if (Result.isError(recorded)) {
    captureError(
      recorded.error,
      handlerErrorContext("search.recordDocxVersionLanguage.recorded_error", {
        source: "native-extraction-docx-language",
      }),
    );
  }
};

const NEAR_DUPLICATE_SIGNATURE_SINK = failureSink({
  event: "native_extraction.near_duplicate_signature_failed",
  expected: [],
});

type RecordVersionSignatureOptions = {
  database: NativeExtractionDatabase;
  recordSignature: ExecuteNativeExtractionDependencies["recordSignature"];
  run: NativeExtractionRun;
  text: string | null;
};

/**
 * Store the MinHash signature near-duplicate detection compares, for every
 * file version that gets text, from the same single hook as the language
 * stamp. Telemetry-only on failure, including a deployment without a
 * content key, which records none: the document stays fully indexed.
 */
const recordVersionSignature = async ({
  database,
  recordSignature,
  run,
  text,
}: RecordVersionSignatureOptions): Promise<void> => {
  if (text === null) {
    return;
  }
  const recorded = await Result.tryPromise({
    try: async () =>
      await recordSignature(database, {
        entityId: run.entityId,
        entityVersionId: run.entityVersionId,
        organizationId: run.organizationId,
        workspaceId: run.workspaceId,
        text,
      }),
    catch: (cause) => cause,
  }).then((result) => result.andThen((written) => written));
  if (Result.isError(recorded)) {
    observeFailure(recorded.error, {
      sink: NEAR_DUPLICATE_SIGNATURE_SINK,
      ctx: { entityId: run.entityId, workspaceId: run.workspaceId },
    });
  }
};

const PDF_CHECK_SINK = failureSink({
  event: "native_extraction.pdf_hidden_text_check_failed",
  expected: [],
});

type RecordVersionPdfCheckOptions = {
  database: NativeExtractionDatabase;
  pdfCheck: ModelPdfCheck | null;
  recordPdfCheck: ExecuteNativeExtractionDependencies["recordPdfCheck"];
  run: NativeExtractionRun;
};

/**
 * Keep what the version's PDF hides, for the people who open it. The text was
 * read without it either way, so a failure here is telemetry only.
 */
const recordVersionPdfCheck = async ({
  database,
  pdfCheck,
  recordPdfCheck,
  run,
}: RecordVersionPdfCheckOptions): Promise<void> => {
  if (pdfCheck === null) {
    return;
  }
  const recorded = await Result.tryPromise({
    try: async () =>
      await recordPdfCheck(database, {
        check: pdfCheck,
        entityId: run.entityId,
        entityVersionId: run.entityVersionId,
        organizationId: run.organizationId,
        sourceSha256Hex: run.sourceSha256Hex,
        workspaceId: run.workspaceId,
      }),
    catch: (cause) => cause,
  });
  if (Result.isError(recorded)) {
    observeFailure(recorded.error, {
      sink: PDF_CHECK_SINK,
      ctx: { entityId: run.entityId, workspaceId: run.workspaceId },
    });
  }
};

const UPLOADED_MAIL_HANDOFF_SINK = failureSink({
  event: "native_extraction.uploaded_mail_handoff_failed",
  expected: [],
});

type RecordUploadedMailOptions = {
  source: ExtractionSource;
  enqueueUploadedMail: ExecuteNativeExtractionDependencies["enqueueUploadedMail"];
  run: NativeExtractionRun;
};

/**
 * Hand every projected file generation to correspondence reconciliation.
 * The worker files email/data-box messages and retires stale correspondence
 * when the current file belongs to another channel.
 *
 * Every transport that stores a file version reaches this run, so uploads
 * from the web, desktop, CLI, MCP and folder imports are covered without
 * per-handler calls. The filing runs in the API's worker, not here: this
 * worker's import graph must stay clear of the API environment. A failed
 * hand-off is reported, and the file stays a fully indexed document.
 */
const recordUploadedMail = async ({
  source,
  enqueueUploadedMail,
  run,
}: RecordUploadedMailOptions): Promise<void> => {
  const handedOff = await Result.tryPromise({
    try: async () =>
      await enqueueUploadedMail({
        file: {
          sourceFileId: run.sourceFileId,
          storageMimeType: source.storageMimeType,
          mimeType: source.extractionMimeType,
        },
        scope: {
          organizationId: run.organizationId,
          workspaceId: run.workspaceId,
          entityId: run.entityId,
        },
      }),
    catch: (cause) => cause,
  });
  if (Result.isError(handedOff)) {
    observeFailure(handedOff.error, {
      sink: UPLOADED_MAIL_HANDOFF_SINK,
      ctx: { entityId: run.entityId, workspaceId: run.workspaceId },
    });
  }
};

/** The text, or the parser's failure as the source operation's own. */
const extractedText = (
  extraction: Result<string | null, ExtractionWorkerError>,
): string | null => {
  if (Result.isError(extraction)) {
    throw extraction.error;
  }
  return extraction.value;
};

/** The read of a stored file whole, within its budget, and its extraction. */
const readAndExtract =
  ({
    extractText,
    key,
    lifecycleSignal,
    maxBytes,
    mimeType,
    readSource,
    scope,
    zipNameCodePage,
  }: {
    extractText: typeof extractFileTextResult;
    key: FileKey;
    lifecycleSignal: AbortSignal;
    maxBytes: number | undefined;
    mimeType: string;
    readSource: typeof readTenantStoredFile;
    scope: S3SigningScope;
    zipNameCodePage: ZipNameCodePage;
  }) =>
  async () => {
    const stored = await withTimeout(
      async (signal) =>
        await readSource({
          key,
          mimeType,
          scope,
          signal,
          ...(maxBytes === undefined ? {} : { maxBytes }),
        }),
      {
        label: "native extraction source read",
        signal: lifecycleSignal,
        timeoutMs: LIMITS.documentProcessingObjectReadTimeoutMs,
      },
    );
    lifecycleSignal.throwIfAborted();
    let pdfCheck: ModelPdfCheck | null = null;
    const found: { unreadPages: readonly number[] | null } = {
      unreadPages: null,
    };
    const text = extractedText(
      await extractText(stored, {
        onPdfCheck: (check) => {
          pdfCheck = check;
        },
        onUnreadPages: (pages) => {
          found.unreadPages = pages;
        },
        signal: lifecycleSignal,
        timeoutMs: LIMITS.documentProcessingExtractionTimeoutMs,
        zipNameCodePage,
      }),
    );
    return {
      buffer: stored.bytes,
      pdfCheck,
      text,
      unreadPages: found.unreadPages,
    };
  };

type NativeRead = {
  fileField: Extract<FieldContent, { type: "file" }>;
  lifecycleSignal: AbortSignal;
  run: NativeExtractionRun;
};

export const readNativeExtraction = async ({
  assignedRead,
  fileField,
  lifecycleSignal,
  run,
  readSource = readTenantStoredFile,
  extractText = extractFileTextResult,
  extractMailboxText = readTenantMailboxText,
  codePage,
}: NativeRead & {
  assignedRead?: S3SigningScope["assignedRead"];
  readSource?: typeof readTenantStoredFile;
  extractText?: typeof extractFileTextResult;
  extractMailboxText?: typeof readTenantMailboxText;
  codePage: () => Promise<ZipNameCodePage>;
}) => {
  const source = pickExtractionSource(fileField);
  const key = createFileKey({
    organizationId: run.organizationId,
    workspaceId: run.workspaceId,
    fileId: source.fileId,
    mimeType: source.storageMimeType,
  });
  // Every read of the run's file is confined to the run's own workspace.
  const scope = {
    ...(assignedRead ? { assignedRead } : {}),
    organizationId: run.organizationId,
    workspaceId: run.workspaceId,
  };
  // A mailbox is streamed into the worker, never read whole; any other
  // file is read, then extracted.
  const mailboxFormat = MAILBOX_FILE_FORMATS.find(
    ({ mimeType }) => mimeType === source.extractionMimeType,
  );
  const { buffer, pdfCheck, text, unreadPages } =
    mailboxFormat !== undefined
      ? {
          buffer: new ArrayBuffer(0),
          unreadPages: null,
          pdfCheck: null,
          text: await withRunSource(async () =>
            extractedText(
              await extractMailboxText({
                key,
                fileName: fileField.fileName,
                format: mailboxFormat,
                scope,
                signal: lifecycleSignal,
                openTimeoutMs: LIMITS.documentProcessingObjectReadTimeoutMs,
                timeoutMs: LIMITS.documentProcessingExtractionTimeoutMs,
              }),
            ),
          ),
        }
      : await withRunSource(
          readAndExtract({
            extractText,
            key,
            lifecycleSignal,
            maxBytes:
              source.fileId === fileField.pdfFileId
                ? LIMITS.fileDerivativePdfMaxBytes
                : undefined,
            mimeType: source.extractionMimeType,
            readSource,
            scope,
            zipNameCodePage: await codePage(),
          }),
        );
  lifecycleSignal.throwIfAborted();

  return {
    buffer,
    pdfCheck,
    text,
    unreadPages,
    source,
    streamed: mailboxFormat !== undefined,
  };
};

export const executeNativeExtraction = async ({
  database,
  fileField,
  lifecycleSignal,
  readSource = readTenantStoredFile,
  run,
  dependencies = EXECUTE_NATIVE_EXTRACTION_DEPENDENCIES,
}: {
  database: NativeExtractionDatabase;
  fileField: Extract<FieldContent, { type: "file" }>;
  lifecycleSignal: AbortSignal;
  readSource?: typeof readTenantStoredFile;
  run: NativeExtractionRun;
  dependencies?: ExecuteNativeExtractionDependencies | undefined;
}): Promise<NativeExtractionProjectionOutcome> => {
  const {
    enqueueUploadedMail,
    extractText,
    extractMailboxText,
    persistProjection,
    readStructure,
    recordLanguage,
    recordPdfCheck,
    recordSignature,
    recordStructure,
    requestAutomaticOcr,
    restoreManualOcr,
    readZipNameCodePage: readOrganizationZipNameCodePage,
  } = dependencies;
  const { buffer, pdfCheck, text, unreadPages, source, streamed } =
    await readNativeExtraction({
      fileField,
      lifecycleSignal,
      run,
      readSource,
      extractText,
      extractMailboxText,
      codePage: async () =>
        await readOrganizationZipNameCodePage(database, run.organizationId),
    });
  const persistedText = text ?? "";
  const encrypted = await encryptContent(run.organizationId, persistedText);
  lifecycleSignal.throwIfAborted();
  const persistenceOutcome = await persistProjection(
    {
      charCount: persistedText.length,
      ciphertext: encrypted.ciphertext,
      entityId: run.entityId,
      entityVersionId: run.entityVersionId,
      fieldId: run.fieldId,
      iv: encrypted.iv,
      organizationId: run.organizationId,
      sourceFileId: run.sourceFileId,
      sourceSha256Hex: run.sourceSha256Hex,
      unreadPages,
      workspaceId: run.workspaceId,
    },
    database,
  );
  if (persistenceOutcome === "source_cancelled") {
    return persistenceOutcome;
  }

  const structureRecorded = await recordNativeDocumentStructure({
    buffer,
    database,
    extractionMimeType: source.extractionMimeType,
    lifecycleSignal,
    readStructure,
    recordStructure,
    run,
    streamed,
    text,
  });
  if (Result.isError(structureRecorded)) {
    throw structureRecorded.error;
  }

  await recordDocxVersionLanguage({
    buffer,
    database,
    extractionMimeType: source.extractionMimeType,
    recordLanguage,
    run,
    text,
  });

  await recordVersionSignature({ database, recordSignature, run, text });

  await recordVersionPdfCheck({ database, pdfCheck, recordPdfCheck, run });

  await recordUploadedMail({ source, enqueueUploadedMail, run });

  if (source.extractionMimeType === PDF_MIME_TYPE) {
    await restoreManualOcr({
      db: database,
      entityId: run.entityId,
      entityVersionId: run.entityVersionId,
      fieldId: run.fieldId,
      organizationId: run.organizationId,
      sourceFileId: run.sourceFileId,
      sourceSha256Hex: run.sourceSha256Hex,
      workspaceId: run.workspaceId,
    });
  }

  if (persistenceOutcome !== "persisted") {
    return persistenceOutcome;
  }

  if (
    source.extractionMimeType === PDF_MIME_TYPE &&
    (unreadPages === null ? text === null : unreadPages.length > 0)
  ) {
    await requestAutomaticOcr({
      db: database,
      entityId: run.entityId,
      entityVersionId: run.entityVersionId,
      fieldId: run.fieldId,
      organizationId: run.organizationId,
      requestSource: "upload",
      sourceFileId: run.sourceFileId,
      sourceSha256Hex: run.sourceSha256Hex,
      workspaceId: run.workspaceId,
    });
  }
  return persistenceOutcome;
};

/**
 * The collaborators of one extraction. Each database-backed one receives the
 * extraction's `database` from `executeNativeExtraction`; none binds a
 * connection of its own.
 */
export type ExecuteNativeExtractionDependencies = {
  enqueueUploadedMail: typeof enqueueUploadedMailFiling;
  extractText: typeof extractFileTextResult;
  extractMailboxText: typeof readTenantMailboxText;
  persistProjection: typeof persistNativeExtractionProjection;
  readStructure: typeof readDocumentStructureResult;
  recordLanguage: typeof recordEntityVersionDetectedLanguage;
  recordPdfCheck: typeof recordPdfHiddenTextCheck;
  recordSignature: typeof recordNearDuplicateSignature;
  recordStructure: typeof recordDocumentStructure;
  requestAutomaticOcr: typeof requestAutomaticDocumentOcr;
  restoreManualOcr: typeof restoreManualOcrRunAfterProjectionLoss;
  readZipNameCodePage: typeof readZipNameCodePage;
};

export const EXECUTE_NATIVE_EXTRACTION_DEPENDENCIES: ExecuteNativeExtractionDependencies =
  {
    enqueueUploadedMail: enqueueUploadedMailFiling,
    extractText: extractFileTextResult,
    extractMailboxText: readTenantMailboxText,
    persistProjection: persistNativeExtractionProjection,
    readStructure: readDocumentStructureResult,
    recordLanguage: recordEntityVersionDetectedLanguage,
    recordPdfCheck: recordPdfHiddenTextCheck,
    recordSignature: recordNearDuplicateSignature,
    recordStructure: recordDocumentStructure,
    requestAutomaticOcr: requestAutomaticDocumentOcr,
    restoreManualOcr: restoreManualOcrRunAfterProjectionLoss,
    readZipNameCodePage,
  };

/**
 * The immutable source identity of a native-extraction run. Both request paths
 * converge on it, so a duplicate enqueue can never create a second run for the
 * same file.
 */
const NATIVE_EXTRACTION_SOURCE_TARGET = [
  documentProcessingRuns.organizationId,
  documentProcessingRuns.kind,
  documentProcessingRuns.entityVersionId,
  documentProcessingRuns.fieldId,
  documentProcessingRuns.sourceFileId,
  documentProcessingRuns.sourceSha256Hex,
  documentProcessingRuns.processorVersion,
];

/** Read handle only: the entity read runs on `rootDb` or on a scoped tx. */
type ExtractionEntityReader = Pick<typeof rootDb, "query">;

/**
 * Load the entity state both request paths decide on. Sharing one query keeps
 * the in-transaction request and the post-commit request resolving the same
 * source file for the same entity.
 */
const readExtractionEntity = async (
  db: ExtractionEntityReader,
  entityId: SafeId<"entity">,
) =>
  await db.query.entities.findFirst({
    where: { id: { eq: entityId } },
    columns: { id: true, workspaceId: true },
    with: {
      workspace: {
        columns: {
          id: true,
          organizationId: true,
        },
      },
      currentVersion: {
        columns: { id: true },
        with: {
          // Fields of one entity version: at most one row per property
          // (fields_property_id_entity_version_id_key), so this is
          // structurally bounded by properties-per-workspace; `limit` pins
          // that same bound explicitly for the lint rule below.
          // `id` is a Bun.randomUUIDv7() primary key (time-ordered), so
          // ordering by it gives a stable field-creation order. This MUST
          // match the ordering `readEntityByIdHandler` applies to the same
          // relation -- both feed `findExtractionFileField`'s "first file
          // field" selection, which must resolve to the SAME field
          // wherever it runs (see findExtractionFileField).
          fields: {
            columns: { content: true, id: true, propertyId: true },
            orderBy: { id: "asc" },
            limit: LIMITS.propertiesCount,
          },
        },
      },
    },
  });

type ExtractionEntity = NonNullable<
  Awaited<ReturnType<typeof readExtractionEntity>>
>;

export type NativeExtractionRunRequest = {
  entityId: SafeId<"entity">;
  entityVersionId: SafeId<"entityVersion">;
  fieldId: SafeId<"field">;
  fileField: Extract<FieldContent, { type: "file" }>;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
};

type NativeExtractionRequestOptions = {
  entityId: SafeId<"entity">;
  entityVersionId: SafeId<"entityVersion">;
  fields: readonly {
    content: FieldContent;
    id: SafeId<"field">;
    propertyId?: SafeId<"property"> | undefined;
  }[];
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  filePropertyId?: SafeId<"property"> | undefined;
};

type NativeExtractionRequestResult = NativeExtractionRunRequest | null;

/**
 * Derive the exact immutable source identity from fields a transaction has
 * persisted in stable creation order. A null result means the search-repair
 * queue, not a document-processing run, owns the projection.
 */
export const nativeExtractionRunRequestForFields = ({
  entityId,
  entityVersionId,
  fields,
  organizationId,
  workspaceId,
  filePropertyId,
}: NativeExtractionRequestOptions): NativeExtractionRequestResult => {
  const fileFieldRow = findExtractionFileFieldRow(fields, filePropertyId);
  if (!fileFieldRow || !requiresDurableNativeExtraction(fileFieldRow.content)) {
    return null;
  }
  return {
    entityId,
    entityVersionId,
    fieldId: fileFieldRow.id,
    fileField: fileFieldRow.content,
    organizationId,
    workspaceId,
  };
};

/** `null` when a search mark, not a durable run, owns this projection. */
const resolveNativeExtractionSource = (
  entityId: SafeId<"entity">,
  entity: ExtractionEntity,
  filePropertyId?: SafeId<"property">,
): NativeExtractionRunRequest | null => {
  const workspace = entity.workspace ?? panic("Entity has no workspace");
  const version =
    entity.currentVersion ?? panic("Entity has no currentVersion");
  return nativeExtractionRunRequestForFields({
    entityId,
    entityVersionId: version.id,
    fields: version.fields,
    filePropertyId,
    organizationId: toSafeId<"organization">(workspace.organizationId),
    workspaceId: toSafeId<"workspace">(workspace.id),
  });
};

/**
 * A file no processing run reads (an encrypted one, or a format with neither
 * a parser nor a PDF rendition) still gets its structure: one whole-file unit
 * that says why it was not read. A later run for the same field, once a
 * rendition exists, replaces it.
 */
const recordUnprocessedFileStructure = async ({
  entity,
  entityId,
  filePropertyId,
  recordStructure,
}: {
  entity: ExtractionEntity;
  entityId: SafeId<"entity">;
  filePropertyId: SafeId<"property"> | undefined;
  recordStructure: NonNullable<
    ProcessExtractionDependencies["recordStructure"]
  >;
}): Promise<void> => {
  const workspace = entity.workspace;
  const version = entity.currentVersion;
  const fileFieldRow =
    version === null
      ? null
      : findExtractionFileFieldRow(version.fields, filePropertyId);
  if (!workspace || !version || !fileFieldRow) {
    return;
  }
  const fileField = fileFieldRow.content;
  await recordStructure({
    source: "none",
    structure: composeDocumentStructure({
      format: resolveExtractionMimeType({
        fileName: fileField.fileName,
        mimeType: fileField.mimeType,
      }),
      maxChars: LIMITS.extractedContentMaxChars,
      reading: fileReading(fileField.encrypted ? "encrypted" : "unsupported"),
      text: null,
      textIsMarkdown: false,
    }),
    target: {
      entityId,
      entityVersionId: version.id,
      fieldId: fileFieldRow.id,
      organizationId: toSafeId<"organization">(workspace.organizationId),
      sourceFileId: fileField.id,
      sourceSha256Hex: fileField.sha256Hex,
      workspaceId: toSafeId<"workspace">(workspace.id),
    },
  });
};

const nativeExtractionRunValues = (request: NativeExtractionRunRequest) =>
  ({
    id: createSafeId<"documentProcessingRun">(),
    ...SCOPED_NATIVE_EXTRACTION_ENQUEUE,
    entityId: request.entityId,
    entityVersionId: request.entityVersionId,
    fieldId: request.fieldId,
    organizationId: request.organizationId,
    processorVersion: DOCUMENT_NATIVE_EXTRACTION_PROCESSOR_VERSION,
    sourceFileId: request.fileField.id,
    sourceSha256Hex: request.fileField.sha256Hex,
    workspaceId: request.workspaceId,
  }) satisfies typeof documentProcessingRuns.$inferInsert;

// 250 rows keep the insert well below PostgreSQL's bound-parameter ceiling
// while reducing a whole-matter copy from one request query per document to a
// small, bounded number of statements.
const NATIVE_EXTRACTION_RUN_INSERT_BATCH_SIZE = 250;
const extractionOwnerDb = rootDb;

/** Insert immutable-source requests in bounded batches on one transaction. */
export const requestNativeExtractionRuns = async ({
  requests,
  tx,
}: {
  requests: readonly NativeExtractionRunRequest[];
  tx: Pick<Transaction, "insert">;
}): Promise<SafeId<"documentProcessingRun">[]> => {
  const insertedRunIds: SafeId<"documentProcessingRun">[] = [];
  const itemBatches = chunkItems(
    requests,
    NATIVE_EXTRACTION_RUN_INSERT_BATCH_SIZE,
  )[Symbol.iterator]();
  const insertFrom = async (): Promise<void> => {
    const nextBatch = itemBatches.next();
    if (nextBatch.done) {
      return;
    }
    const inserted = await tx
      .insert(documentProcessingRuns)
      .values(nextBatch.value.map(nativeExtractionRunValues))
      .onConflictDoNothing({ target: NATIVE_EXTRACTION_SOURCE_TARGET })
      .returning({ id: documentProcessingRuns.id });
    pushEach(
      insertedRunIds,
      inserted.map(({ id }) => id),
    );
    await insertFrom();
  };
  await insertFrom();
  return insertedRunIds;
};

/**
 * Request descriptions for a member on the owner connection: a scoped
 * session may insert only native extraction requests. The runs are handed
 * to the processing queue once their transaction commits.
 */
export const requestDocumentDescriptionRunsAsOwner = async (
  requests: readonly DescriptionRunRequest[],
  enqueueRun: (
    runId: SafeId<"documentProcessingRun">,
  ) => Promise<void> = enqueueDocumentDescriptionRun,
): Promise<SafeId<"documentProcessingRun">[]> => {
  const requested = await withAggregateTransaction(
    extractionOwnerDb,
    async (tx) =>
      await requestDocumentDescriptionRuns({ requests, tx, now: new Date() }),
  );
  await Promise.all(requested.queuedRunIds.map(enqueueRun));
  return requested.runIds;
};

/** Descriptions a matter's activation asks for at once; the census paces the rest. */
const MATTER_ACTIVATION_DESCRIPTIONS = 50;

/**
 * A matter just became active for document understanding: request the
 * description of its first files at once, with no acting member, on the
 * owner connection. The description census requests the rest, paced, and
 * never asks twice for the same version.
 */
export const requestMatterDescriptionsAsOwner = async (
  workspaceId: SafeId<"workspace">,
  enqueueRun: (
    runId: SafeId<"documentProcessingRun">,
  ) => Promise<void> = enqueueDocumentDescriptionRun,
): Promise<SafeId<"documentProcessingRun">[]> => {
  const page = await censusDocumentDescriptionPage({
    afterRecordId: null,
    db: extractionOwnerDb,
    size: MATTER_ACTIVATION_DESCRIPTIONS,
    workspaceId,
  });
  await Promise.all(page.runIds.map(enqueueRun));
  return page.runIds;
};

/**
 * Owner-connection run writes hold their organizations and workspaces first,
 * and hand `write` only the requests whose parents are still live. Lifecycle
 * deletion holds the organization, then cascades through the workspace to the
 * entity and its runs. A run write share-locks its entity, version and field
 * (the row's gate trigger) and then waits on any run a deletion has already
 * removed, so without the parents first it can hold the entity the deletion
 * is about to take.
 */
const writeRunsUnderLiveParents = async <
  Request extends Pick<
    NativeExtractionRunRequest,
    "organizationId" | "workspaceId"
  >,
  T,
>(
  database: Pick<typeof rootDb, "transaction">,
  requests: readonly Request[],
  write: (tx: Transaction, live: readonly Request[]) => Promise<T>,
): Promise<T> =>
  await withAggregateTransaction(database, async (tx: Transaction) => {
    const parents = await lockForWrite(tx, {
      organizationIds: requests.map((request) => request.organizationId),
      workspaceIds: requests.map((request) => request.workspaceId),
    });
    return await write(
      tx,
      requests.filter(
        (request) =>
          parents.organizationIds.has(request.organizationId) &&
          parents.workspaceIds.has(request.workspaceId),
      ),
    );
  });

/** Insert an operator repair page without exposing the owner transaction. */
export const requestNativeExtractionRunsAsOwner = async (
  requests: readonly NativeExtractionRunRequest[],
): Promise<SafeId<"documentProcessingRun">[]> =>
  await writeRunsUnderLiveParents(
    extractionOwnerDb,
    requests,
    async (tx, live) =>
      await requestNativeExtractionRuns({ requests: live, tx }),
  );

/**
 * Commit the durable extraction request with the mutation that creates its
 * source file, so no crash can land the file without the request.
 *
 * The row is exactly the shape `document_processing_runs_native_extraction_insert`
 * admits for a scoped transaction: a queued, unattributed, upload-sourced
 * native-extraction request for a workspace the transaction already holds.
 * Everything after the insert (queue handoff, retries, state transitions)
 * remains root-writer work. Callers enqueue the returned run id after commit,
 * or call `processExtraction` when they do not retain it, to accelerate what
 * this row already guarantees.
 *
 * Returns the run id this transaction created, or `null` when the entity needs
 * no durable extraction or an equivalent run already exists.
 */
export const requestNativeExtractionRun = async ({
  entityId,
  filePropertyId,
  tx,
}: {
  entityId: SafeId<"entity">;
  filePropertyId?: SafeId<"property"> | undefined;
  tx: Transaction;
}): Promise<SafeId<"documentProcessingRun"> | null> => {
  const entity = await readExtractionEntity(tx, entityId);
  if (!entity) {
    return null;
  }
  const source = resolveNativeExtractionSource(
    entityId,
    entity,
    filePropertyId,
  );
  if (!source) {
    return null;
  }
  const inserted = await requestNativeExtractionRuns({
    requests: [source],
    tx,
  });
  return inserted.at(0) ?? null;
};

/**
 * Durably request native extraction for the entity's selected file. The
 * document-processing worker owns extraction, persistence, indexing, and
 * retries; callers may still treat this as best-effort because the committed
 * run and bounded repair scan own eventual completion.
 *
 * Callers run it after their own transaction has committed, often detached
 * from the request, so no request scope is left to write the run through; the
 * run is written on the owner connection.
 */
export const processExtraction = async (
  entityId: SafeId<"entity">,
  options?: {
    filePropertyId?: SafeId<"property"> | undefined;
  },
  {
    database = extractionOwnerDb,
    enqueueRun = enqueueDocumentProcessingRun,
    indexEntity = async (id) => await getSearchMaintenance().indexEntity(id),
    recordStructure = async (input) =>
      await recordDocumentStructure(extractionOwnerDb, input),
  }: ProcessExtractionDependencies = {},
): Promise<void> => {
  const entity = await readExtractionEntity(database, entityId);

  if (!entity) {
    return;
  }

  const source = resolveNativeExtractionSource(
    entityId,
    entity,
    options?.filePropertyId,
  );
  if (!source) {
    await indexEntity(entityId);
    await recordUnprocessedFileStructure({
      entity,
      entityId,
      filePropertyId: options?.filePropertyId,
      recordStructure,
    });
    return;
  }

  const { entityVersionId, fieldId, fileField, organizationId, workspaceId } =
    source;
  const inserted = await writeRunsUnderLiveParents(
    database,
    [source],
    async (tx, live) =>
      live.length === 0
        ? null
        : await requestNativeExtractionRuns({ requests: live, tx }),
  );
  if (inserted === null) {
    return;
  }
  const created = inserted.at(0);
  if (created) {
    await enqueueRun(created);
    return;
  }
  const existing = (
    await database
      .select({
        id: documentProcessingRuns.id,
        status: documentProcessingRuns.status,
      })
      .from(documentProcessingRuns)
      .where(
        and(
          eq(documentProcessingRuns.organizationId, organizationId),
          eq(documentProcessingRuns.workspaceId, workspaceId),
          eq(documentProcessingRuns.entityId, entityId),
          eq(documentProcessingRuns.entityVersionId, entityVersionId),
          eq(documentProcessingRuns.fieldId, fieldId),
          eq(documentProcessingRuns.sourceFileId, fileField.id),
          eq(documentProcessingRuns.sourceSha256Hex, fileField.sha256Hex),
          eq(
            documentProcessingRuns.kind,
            SCOPED_NATIVE_EXTRACTION_ENQUEUE.kind,
          ),
          eq(
            documentProcessingRuns.processorVersion,
            DOCUMENT_NATIVE_EXTRACTION_PROCESSOR_VERSION,
          ),
        ),
      )
      .limit(1)
  ).at(0);
  if (!existing) {
    return;
  }
  if (existing.status === "queued") {
    await enqueueRun(existing.id);
    return;
  }
  if (existing.status !== "succeeded") {
    return;
  }

  const projection = await database.query.extractedContent.findFirst({
    where: {
      entityId: { eq: entityId },
      organizationId: { eq: organizationId },
      sourceEntityVersionId: { eq: entityVersionId },
      sourceFieldId: { eq: fieldId },
      sourceFileId: { eq: fileField.id },
      sourceSha256Hex: { eq: fileField.sha256Hex },
      workspaceId: { eq: workspaceId },
    },
    columns: { entityId: true },
  });
  if (projection) {
    // The durable extraction still matches; rebuild a projection that may
    // have been deliberately removed during version rollback.
    await indexEntity(entityId);
    return;
  }

  // The unique run belongs to this immutable source, but its succeeded
  // projection was replaced by a later version. Requeue it conditionally so
  // rollback can reconstruct the promoted version without racing a worker.
  // Unlike the insert, an update locks its own run row before the gate
  // trigger share-locks the entity, so it never holds the entity while it
  // waits on a run an organization deletion has already removed.
  const requeued = await database
    .update(documentProcessingRuns)
    .set({
      attemptCount: 0,
      claimedAt: null,
      claimedBy: null,
      errorAt: null,
      errorCode: null,
      errorMessage: null,
      finishedAt: null,
      nextAttemptAt: null,
      nextDeliveryAt: null,
      progressCompleted: 0,
      progressTotal: null,
      startedAt: null,
      status: "queued",
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(documentProcessingRuns.id, existing.id),
        eq(documentProcessingRuns.status, "succeeded"),
      ),
    )
    .returning({ id: documentProcessingRuns.id });
  const retry = requeued.at(0);
  if (retry) {
    await enqueueRun(retry.id);
  }
};

export type ProcessExtractionDependencies = {
  database?: Pick<typeof rootDb, "query" | "select" | "transaction" | "update">;
  enqueueRun?: typeof enqueueDocumentProcessingRun;
  indexEntity?: (entityId: SafeId<"entity">) => Promise<void>;
  recordStructure?: (
    input: Parameters<typeof recordDocumentStructure>[1],
  ) => Promise<boolean>;
};
