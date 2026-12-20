/**
 * Local OCR: reads the source PDF within the run's storage scope, runs
 * `ocr-local-worker.ts` in an isolated subprocess, and revalidates its
 * JSON output before assembling the shared result shape. The image uses a separate renderer and recognizer for each page,
 * with one deadline for the document.
 */

import { Result } from "better-result";

import { envDocumentProcessingWorker } from "@/api/env-document-processing-worker";
import {
  assembleDocumentOcrResult,
  DocumentOcrError,
  type DocumentOcrResult,
  validateOcrResult,
} from "@/api/lib/document-processing-ocr-result";
import { withRunSource } from "@/api/lib/document-understanding/run-source";
import type { FileKey } from "@/api/lib/file-key";
import { LIMITS } from "@/api/lib/limits";
import type { S3SigningScope } from "@/api/lib/s3-presign";
import {
  readTenantS3ArrayBuffer,
  S3ObjectTooLargeError,
} from "@/api/lib/s3-presign";
import type { spawnWorker } from "@/api/lib/subprocess";

import { recognizeIndexedLocalPages } from "./local-pages";

export const recognizePdfTextLocally = async ({
  resolveModelDir = () => envDocumentProcessingWorker.DOCUMENT_OCR_MODEL_DIR,
  runWorker,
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
  Result.flatten(
    await Result.tryPromise({
      try: async () => {
        const modelDir = resolveModelDir();
        if (!modelDir) {
          return Result.err(
            new DocumentOcrError({
              code: "not_configured",
              message: "DOCUMENT_OCR_MODEL_DIR is required by the OCR worker",
            }),
          );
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
        const pages = await recognizeIndexedLocalPages({
          source: new Blob([source]),
          signal,
          modelDir,
          runWorker,
        });
        if (pages.isErr()) {
          return Result.err(pages.error);
        }
        return Result.ok(
          validateOcrResult(
            assembleDocumentOcrResult(pages.value.map((page) => page.content)),
          ),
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
    }),
  );

export const isLocalDocumentOcrConfigured = (): boolean =>
  envDocumentProcessingWorker.DOCUMENT_OCR_MODEL_DIR !== undefined;
