/**
 * Local OCR: reads the source PDF within the run's storage scope, runs
 * `ocr-local-worker.ts` in an isolated subprocess, and revalidates its
 * JSON output before assembling the shared result shape. The image uses a separate renderer and recognizer for each page,
 * with one deadline for the document.
 */

import { Result } from "better-result";

import { envDocumentProcessingWorker } from "@/api/env-document-processing-worker";
import type { DocumentOcrPage } from "@/api/lib/document-processing-contract";
import {
  assembleDocumentOcrResult,
  DocumentOcrError,
  type DocumentOcrResult,
  OCR_TIMEOUT_MS,
  parseOcrPage,
  validateOcrResult,
} from "@/api/lib/document-processing-ocr-result";
import { withRunSource } from "@/api/lib/document-understanding/run-source";
import type { FileKey } from "@/api/lib/file-key";
import { hasNativePdfWorker } from "@/api/lib/files/darkline";
import { LIMITS } from "@/api/lib/limits";
import { recognizeNativePages } from "@/api/lib/ocr-local/native-pages";
import {
  resolveRuntimeWorkerPath,
  RUNTIME_WORKER_FILES,
} from "@/api/lib/runtime-worker-path";
import type { S3SigningScope } from "@/api/lib/s3-presign";
import {
  readTenantS3ArrayBuffer,
  S3ObjectTooLargeError,
} from "@/api/lib/s3-presign";
import { spawnWorker } from "@/api/lib/subprocess";
import { isRecord, isUnknownArray } from "@/api/lib/type-guards";

const WORKER_PATH = resolveRuntimeWorkerPath({
  outputFile: RUNTIME_WORKER_FILES.ocrLocal,
  sourceDir: import.meta.dir,
  sourceFile: "ocr-local-worker.ts",
});

const parseWorkerOutput = (raw: string): DocumentOcrPage[] => {
  const invalid = () =>
    new DocumentOcrError({
      code: "invalid_response",
      message: "OCR worker returned an invalid result",
    });
  const parsed = Result.try((): unknown => JSON.parse(raw));
  const value = parsed.isOk() ? parsed.value : null;
  if (!isRecord(value) || !isUnknownArray(value["pages"])) {
    throw invalid();
  }
  const pages: DocumentOcrPage[] = [];
  for (const pageValue of value["pages"]) {
    const page = parseOcrPage(pageValue);
    if (page === null) {
      throw invalid();
    }
    pages.push(page);
  }
  return pages;
};

export const recognizePdfTextLocally = async ({
  resolveModelDir = () => envDocumentProcessingWorker.DOCUMENT_OCR_MODEL_DIR,
  runWorker = spawnWorker,
  scope,
  signal,
  sourceKey,
}: {
  /** The run's organization/workspace; the source is read within it. */
  scope: S3SigningScope;
  signal: AbortSignal;
  /** A file key: the source was scanned when it was stored. */
  sourceKey: FileKey;
  resolveModelDir?: () => string | undefined;
  runWorker?: typeof spawnWorker;
}): Promise<Result<DocumentOcrResult, DocumentOcrError>> =>
  await Result.tryPromise({
    try: async () => {
      const modelDir = resolveModelDir();
      if (!modelDir) {
        throw new DocumentOcrError({
          code: "not_configured",
          message: "DOCUMENT_OCR_MODEL_DIR is required by the OCR worker",
        });
      }

      // The read refuses an oversized source by its length, before its body.
      const source = await withRunSource(
        async () =>
          await readTenantS3ArrayBuffer({
            key: sourceKey,
            maxBytes: LIMITS.documentOcrSourceMaxBytes,
            scope,
            signal,
          }),
      );
      signal.throwIfAborted();
      if (hasNativePdfWorker()) {
        const pages = await recognizeNativePages({
          source: new Blob([source]),
          signal,
          modelDir,
        });
        if (pages.isErr()) {
          throw pages.error;
        }
        return validateOcrResult(assembleDocumentOcrResult(pages.value));
      }
      const output = await runWorker({
        workerPath: WORKER_PATH,
        args: [modelDir],
        stdin: new Blob([source]),
        timeoutMs: OCR_TIMEOUT_MS,
        signal,
      });
      if (Result.isError(output)) {
        throw new DocumentOcrError({
          code: "request_failed",
          message: "OCR worker failed",
          cause: output.error,
        });
      }
      signal.throwIfAborted();

      return validateOcrResult(
        assembleDocumentOcrResult(parseWorkerOutput(output.value)),
      );
    },
    catch: (cause) => {
      if (cause instanceof DocumentOcrError) {
        return cause;
      }
      return S3ObjectTooLargeError.is(cause)
        ? new DocumentOcrError({
            code: "response_too_large",
            message: "OCR source document exceeded the allowed size",
            cause,
          })
        : new DocumentOcrError({
            code: "request_failed",
            message: "Local OCR failed",
            cause,
          });
    },
  });

export const isLocalDocumentOcrConfigured = (): boolean =>
  envDocumentProcessingWorker.DOCUMENT_OCR_MODEL_DIR !== undefined;
