/**
 * The work of a `structure` processing run: record the structure of a file
 * whose processing already happened (or never will, for an encrypted or
 * unsupported file). It reads the source file only when nothing it already
 * stores can describe it, and never when the record is current or the parser
 * has already refused the file.
 */

import { Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import type { documentProcessingRuns } from "@/api/db/schema";
import { documentUnderstandingRecords } from "@/api/db/schema";
import type { FieldContent } from "@/api/db/schema-validators";
import type { RootDatabase } from "@/api/db/types";
import { loadStructureSourceProjection } from "@/api/lib/document-content-provenance";
import type { CurrentDocumentSource } from "@/api/lib/document-processing-queue-policy";
import {
  composeDocumentStructure,
  DOCUMENT_STRUCTURE_VERSION,
  fileReading,
  isExtractedTextCut,
} from "@/api/lib/document-understanding/layers";
import { ocrResultStructure } from "@/api/lib/document-understanding/ocr-structure";
import { recordDocumentStructure } from "@/api/lib/document-understanding/record-structure";
import type { DocumentStructureTarget } from "@/api/lib/document-understanding/record-structure";
import { withRunSource } from "@/api/lib/document-understanding/run-source";
import {
  extractsMarkdownText,
  hasDocumentStructureReader,
} from "@/api/lib/document-understanding/structure-protocol";
import { isSourceUnparseable } from "@/api/lib/document-understanding/text-reading";
import {
  EXTRACTION_WORKER_ERROR_CODE,
  type ExtractionWorkerError,
} from "@/api/lib/errors/tagged-errors";
import { createFileKey } from "@/api/lib/file-key";
import { readTenantStoredFile } from "@/api/lib/file-scan/stored-file";
import { LIMITS } from "@/api/lib/limits";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import {
  readDocumentStructureResult,
  resolveExtractionMimeType,
} from "@/api/lib/search/extract-content";
import {
  pickExtractionSource,
  requiresDurableNativeExtraction,
} from "@/api/lib/search/process-extraction";
import { withTimeout } from "@/api/lib/with-timeout";

const STRUCTURE_PARSER_SINK = failureSink({
  event: "document_structure.parser_failed",
  expected: [],
});

type StructureRun = Pick<
  typeof documentProcessingRuns.$inferSelect,
  | "entityId"
  | "entityVersionId"
  | "fieldId"
  | "organizationId"
  | "sourceFileId"
  | "sourceSha256Hex"
  | "workspaceId"
>;

export type StructureRunOutcome =
  /** The record already held the current structure; nothing was read. */
  | "current"
  | "recorded"
  /** The run's source is no longer the entity's current file. */
  | "source_superseded";

/** The subset of a stored OCR payload the structure reads. */
const storedOcrPagesSchema = v.object({
  version: v.literal(1),
  pages: v.array(
    v.object({
      lines: v.array(v.object({ text: v.string() })),
      origin: v.optional(v.literal("file")),
    }),
  ),
});

export type StructureRunDependencies = {
  readSource: typeof readTenantStoredFile;
  readStructure: typeof readDocumentStructureResult;
  recordStructure: typeof recordDocumentStructure;
};

const DEFAULT_DEPENDENCIES: StructureRunDependencies = {
  readSource: readTenantStoredFile,
  readStructure: readDocumentStructureResult,
  recordStructure: recordDocumentStructure,
};

export const isCurrentStructureSource = (
  run: StructureRun,
  source: CurrentDocumentSource | null,
): source is CurrentDocumentSource & {
  content: Extract<FieldContent, { type: "file" }>;
} =>
  source !== null &&
  !source.entityReadOnly &&
  source.versionDeletedAt === null &&
  source.currentVersionId === run.entityVersionId &&
  source.fieldEntityVersionId === run.entityVersionId &&
  source.content.type === "file" &&
  source.content.id === run.sourceFileId &&
  source.content.sha256Hex === run.sourceSha256Hex;

/** Whether the record already describes these bytes with the current builder. */
const hasCurrentDocumentStructure = async (
  database: Pick<RootDatabase, "select">,
  run: StructureRun,
): Promise<boolean> =>
  (
    await database
      .select({ id: documentUnderstandingRecords.id })
      .from(documentUnderstandingRecords)
      .where(
        and(
          eq(documentUnderstandingRecords.organizationId, run.organizationId),
          eq(documentUnderstandingRecords.entityVersionId, run.entityVersionId),
          eq(documentUnderstandingRecords.fieldId, run.fieldId),
          eq(documentUnderstandingRecords.sourceSha256Hex, run.sourceSha256Hex),
          eq(
            documentUnderstandingRecords.structureVersion,
            DOCUMENT_STRUCTURE_VERSION,
          ),
        ),
      )
      .limit(1)
  ).length > 0;

export const executeStructureRun = async ({
  database,
  dependencies = DEFAULT_DEPENDENCIES,
  lifecycleSignal,
  run,
  source,
}: {
  database: RootDatabase;
  dependencies?: StructureRunDependencies;
  lifecycleSignal: AbortSignal;
  run: StructureRun;
  source: CurrentDocumentSource | null;
}): Promise<Result<StructureRunOutcome, ExtractionWorkerError>> => {
  if (!isCurrentStructureSource(run, source)) {
    return Result.ok("source_superseded");
  }
  if (await hasCurrentDocumentStructure(database, run)) {
    return Result.ok("current");
  }
  const fileField = source.content;
  const target: DocumentStructureTarget = {
    entityId: run.entityId,
    entityVersionId: run.entityVersionId,
    fieldId: run.fieldId,
    organizationId: run.organizationId,
    sourceFileId: run.sourceFileId,
    sourceSha256Hex: run.sourceSha256Hex,
    workspaceId: run.workspaceId,
  };
  const format = resolveExtractionMimeType({
    fileName: fileField.fileName,
    mimeType: fileField.mimeType,
  });

  // A file no run reads says why, from its field alone.
  if (!requiresDurableNativeExtraction(fileField)) {
    await dependencies.recordStructure(database, {
      source: "none",
      structure: composeDocumentStructure({
        format,
        maxChars: LIMITS.extractedContentMaxChars,
        reading: fileReading(fileField.encrypted ? "encrypted" : "unsupported"),
        text: null,
        textIsMarkdown: false,
      }),
      target,
    });
    return Result.ok("recorded");
  }

  const projection = await loadStructureSourceProjection(
    database,
    "document-structure",
    run,
  );
  const text = projection === null ? null : await projection.readText();

  // An OCR projection already holds every page the file has.
  if (projection?.readOcrPayload && text !== null) {
    const payload = v.parse(
      storedOcrPagesSchema,
      JSON.parse(await projection.readOcrPayload()),
    );
    await dependencies.recordStructure(database, {
      source: "ocr",
      structure: ocrResultStructure({
        payload,
        text,
        truncated: isExtractedTextCut({
          charCount: text.length,
          maxChars: LIMITS.extractedContentMaxChars,
        }),
      }),
      target,
    });
    return Result.ok("recorded");
  }

  const extraction = pickExtractionSource(fileField);
  // A format with no structural reading is described by its text alone, so
  // its bytes are not read.
  if (!hasDocumentStructureReader(extraction.extractionMimeType)) {
    await dependencies.recordStructure(database, {
      source: "native",
      structure: composeDocumentStructure({
        format: extraction.extractionMimeType,
        maxChars: LIMITS.extractedContentMaxChars,
        reading: null,
        text,
        textIsMarkdown: extractsMarkdownText(extraction.extractionMimeType),
      }),
      target,
    });
    return Result.ok("recorded");
  }
  if (await isSourceUnparseable(database, run)) {
    await dependencies.recordStructure(database, {
      source: text === null ? "none" : "native",
      structure: composeDocumentStructure({
        format: extraction.extractionMimeType,
        maxChars: LIMITS.extractedContentMaxChars,
        reading: null,
        text,
        textIsMarkdown: extractsMarkdownText(extraction.extractionMimeType),
      }),
      target,
    });
    return Result.ok("recorded");
  }
  lifecycleSignal.throwIfAborted();
  const stored = await withTimeout(
    async (signal) =>
      await withRunSource(
        async () =>
          await dependencies.readSource({
            key: createFileKey({
              organizationId: run.organizationId,
              workspaceId: run.workspaceId,
              fileId: extraction.fileId,
              mimeType: extraction.storageMimeType,
            }),
            mimeType: extraction.extractionMimeType,
            scope: {
              organizationId: run.organizationId,
              workspaceId: run.workspaceId,
            },
            signal,
            ...(extraction.fileId === fileField.pdfFileId
              ? { maxBytes: LIMITS.fileDerivativePdfMaxBytes }
              : {}),
          }),
      ),
    {
      label: "structure source read",
      signal: lifecycleSignal,
      timeoutMs: LIMITS.documentProcessingObjectReadTimeoutMs,
    },
  );
  const reading = await dependencies.readStructure({
    bytes: stored.bytes,
    mimeType: extraction.extractionMimeType,
    signal: lifecycleSignal,
    timeoutMs: LIMITS.documentProcessingExtractionTimeoutMs,
  });
  // The parser read these bytes and refused them, and would again: the record
  // is built from the text alone, and says the file is unreadable when there
  // is none. Any other worker failure says nothing about the file.
  if (reading.isErr()) {
    if (reading.error.code !== EXTRACTION_WORKER_ERROR_CODE.parser) {
      return Result.err(reading.error);
    }
    observeFailure(reading.error, {
      sink: STRUCTURE_PARSER_SINK,
      ctx: { entityId: run.entityId, workspaceId: run.workspaceId },
    });
  }
  lifecycleSignal.throwIfAborted();
  await dependencies.recordStructure(database, {
    source: "native",
    structure: composeDocumentStructure({
      format: extraction.extractionMimeType,
      maxChars: LIMITS.extractedContentMaxChars,
      reading: reading.isErr() ? null : reading.value,
      text,
      textIsMarkdown: extractsMarkdownText(extraction.extractionMimeType),
    }),
    target,
  });
  return Result.ok("recorded");
};
