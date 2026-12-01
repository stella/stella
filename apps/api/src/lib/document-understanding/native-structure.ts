/**
 * The structure layer a native-extraction run records for the file it read.
 * It runs inside the run, after the text projection is stored, so a run never
 * completes without its file's structure (`completeDocumentProcessingRun`
 * refuses to).
 */

import { Result } from "better-result";

import type { RootDatabase } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { composeDocumentStructure } from "@/api/lib/document-understanding/layers";
import type { recordDocumentStructure } from "@/api/lib/document-understanding/record-structure";
import { extractsMarkdownText } from "@/api/lib/document-understanding/structure-protocol";
import {
  type ExtractionWorkerError,
  SUBPROCESS_TERMINATION_REASON,
} from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import type { readDocumentStructureResult } from "@/api/lib/search/extract-content";

const STRUCTURE_READ_SINK = failureSink({
  event: "native_extraction.document_structure_read_failed",
  expected: [],
});

export type NativeStructureRun = {
  entityId: SafeId<"entity">;
  entityVersionId: SafeId<"entityVersion">;
  fieldId: SafeId<"field">;
  organizationId: SafeId<"organization">;
  sourceFileId: string;
  sourceSha256Hex: string;
  workspaceId: SafeId<"workspace">;
};

/**
 * Read the file's structure in the extraction worker, join it with the text
 * the run extracted and store it. A reading the worker could not produce
 * falls back to the text-derived structure and is observed; an externally
 * killed worker says nothing about the file, so it is returned for the run
 * to fail the attempt and retry.
 */
export const recordNativeDocumentStructure = async ({
  buffer,
  database,
  extractionMimeType,
  lifecycleSignal,
  readStructure,
  recordStructure,
  run,
  streamed,
  text,
}: {
  buffer: ArrayBuffer;
  database: Pick<RootDatabase, "transaction">;
  extractionMimeType: string;
  lifecycleSignal: AbortSignal;
  readStructure: typeof readDocumentStructureResult;
  recordStructure: typeof recordDocumentStructure;
  run: NativeStructureRun;
  /** A streamed mailbox, whose bytes the run never held. */
  streamed: boolean;
  text: string | null;
}): Promise<Result<void, ExtractionWorkerError>> => {
  const reading = streamed
    ? Result.ok(null)
    : await readStructure({
        bytes: buffer,
        mimeType: extractionMimeType,
        signal: lifecycleSignal,
        timeoutMs: LIMITS.documentProcessingExtractionTimeoutMs,
      });
  lifecycleSignal.throwIfAborted();
  if (
    Result.isError(reading) &&
    reading.error.termination?.reason === SUBPROCESS_TERMINATION_REASON.external
  ) {
    return Result.err(reading.error);
  }
  if (Result.isError(reading)) {
    observeFailure(reading.error, {
      sink: STRUCTURE_READ_SINK,
      ctx: { entityId: run.entityId, workspaceId: run.workspaceId },
    });
  }
  const structure = composeDocumentStructure({
    format: extractionMimeType,
    maxChars: LIMITS.extractedContentMaxChars,
    reading: Result.isError(reading) ? null : reading.value,
    text,
    textIsMarkdown: extractsMarkdownText(extractionMimeType),
  });
  await recordStructure(database, {
    source: "native",
    structure,
    target: {
      entityId: run.entityId,
      entityVersionId: run.entityVersionId,
      fieldId: run.fieldId,
      organizationId: run.organizationId,
      sourceFileId: run.sourceFileId,
      sourceSha256Hex: run.sourceSha256Hex,
      workspaceId: run.workspaceId,
    },
  });
  return Result.ok(undefined);
};
