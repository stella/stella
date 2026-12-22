import { Result } from "better-result";

import {
  DocumentOcrError,
  OCR_TIMEOUT_MS,
  parseOcrPage,
} from "@/api/lib/document-processing-ocr-result";
import { hasNativePdfWorker } from "@/api/lib/files/darkline";
import { LIMITS } from "@/api/lib/limits";
import {
  resolveRuntimeWorkerPath,
  RUNTIME_WORKER_FILES,
} from "@/api/lib/runtime-worker-path";
import { spawnWorker } from "@/api/lib/subprocess";
import { isRecord, isUnknownArray } from "@/api/lib/type-guards";

import {
  type IndexedOcrPage,
  recognizeIndexedNativePages,
} from "./native-pages";

const WORKER_PATH = resolveRuntimeWorkerPath({
  outputFile: RUNTIME_WORKER_FILES.ocrLocal,
  sourceDir: import.meta.dir,
  sourceFile: "ocr-local-worker.ts",
});

const parseWorkerOutput = (
  raw: string,
  pageNumbers?: readonly number[],
): Result<IndexedOcrPage[], DocumentOcrError> => {
  const invalid = () =>
    new DocumentOcrError({
      code: "invalid_response",
      message: "OCR worker returned an invalid result",
    });
  const parsed = Result.try((): unknown => JSON.parse(raw));
  const value = parsed.isOk() ? parsed.value : null;
  if (!isRecord(value) || !isUnknownArray(value["pages"])) {
    return Result.err(invalid());
  }
  if (pageNumbers && value["pages"].length !== pageNumbers.length) {
    return Result.err(invalid());
  }
  const pages: IndexedOcrPage[] = [];
  for (const pageValue of value["pages"]) {
    const page = parseOcrPage(pageValue);
    if (page === null) {
      return Result.err(invalid());
    }
    const pageNumber = pageNumbers
      ? pageNumbers[pages.length]
      : pages.length + 1;
    if (
      pageNumber === undefined ||
      (pageNumbers &&
        (!isRecord(pageValue) || pageValue["pageNumber"] !== pageNumber))
    ) {
      return Result.err(invalid());
    }
    pages.push({ pageNumber, content: page });
  }
  return Result.ok(pages);
};

type LocalOptions = Parameters<typeof recognizeIndexedNativePages>[0] & {
  runWorker?: typeof spawnWorker | undefined;
};

const workerFailure = (cause: unknown) =>
  new DocumentOcrError({
    code: "request_failed",
    message: "Local OCR worker failed",
    cause,
  });

export const recognizeIndexedLocalPages = async ({
  runWorker = spawnWorker,
  ...input
}: LocalOptions) =>
  Result.flatten(
    await Result.tryPromise({
      try: async () => {
        if (hasNativePdfWorker()) {
          return recognizeIndexedNativePages(input);
        }
        const { source, signal, modelDir, pageNumbers } = input;
        const output = await runWorker({
          workerPath: WORKER_PATH,
          args: pageNumbers
            ? [modelDir, ...pageNumbers.map(String)]
            : [modelDir],
          stdin: source,
          timeoutMs: OCR_TIMEOUT_MS,
          signal,
        });
        if (output.isErr()) {
          return Result.err(workerFailure(output.error));
        }
        signal.throwIfAborted();
        if (
          Buffer.byteLength(output.value) > LIMITS.documentOcrPayloadMaxBytes
        ) {
          return Result.err(
            new DocumentOcrError({
              code: "response_too_large",
              message: "OCR result exceeds the page geometry budget",
            }),
          );
        }
        return parseWorkerOutput(output.value, pageNumbers);
      },
      catch: workerFailure,
    }),
  );
