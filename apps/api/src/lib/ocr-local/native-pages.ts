import { Result } from "better-result";

import { OCR_MAX_PAGES } from "@/api/lib/document-processing-contract";
import type { DocumentOcrPage } from "@/api/lib/document-processing-contract";
import {
  DocumentOcrError,
  OCR_TIMEOUT_MS,
  parseOcrPage,
} from "@/api/lib/document-processing-ocr-result";
import {
  ocrRenderEdge,
  readDarklineInfo,
  renderDarklinePage,
} from "@/api/lib/files/darkline";
import { LIMITS } from "@/api/lib/limits";
import {
  resolveRuntimeWorkerPath,
  RUNTIME_WORKER_FILES,
} from "@/api/lib/runtime-worker-path";
import { spawnBinaryWorker } from "@/api/lib/subprocess";

// The renderer and recognizer run sequentially under the same deadline.
// Each has its own supervised PID; no renderer outlives a cancelled job.
export const recognizeNativePages = async ({
  source,
  signal,
  modelDir,
}: {
  source: Blob;
  signal: AbortSignal;
  modelDir: string;
}) => {
  const deadline = AbortSignal.any([
    signal,
    AbortSignal.timeout(OCR_TIMEOUT_MS),
  ]);
  const bounds = { signal: deadline, timeoutMs: OCR_TIMEOUT_MS };
  const input = {
    ...bounds,
    stdin: source,
    maxRssBytes: LIMITS.pdfRenderWorkerRssMaxBytes,
  };
  const info = await readDarklineInfo(input);
  if (info.isErr()) {
    return Result.err(
      new DocumentOcrError({
        code: "request_failed",
        message: "OCR page inspection failed",
        cause: info.error,
      }),
    );
  }
  if (info.value.pages.length > OCR_MAX_PAGES) {
    return Result.err(
      new DocumentOcrError({
        code: "page_limit_exceeded",
        message: "Too many pages for local OCR",
      }),
    );
  }
  const pages: DocumentOcrPage[] = [];
  let total = 0;
  const readNext = async (): Promise<
    Result<DocumentOcrPage[], DocumentOcrError>
  > => {
    const page = info.value.pages.at(pages.length);
    if (!page) {
      return Result.ok(pages);
    }
    const png = await renderDarklinePage({
      ...input,
      page: page.page,
      edge: ocrRenderEdge(page),
    });
    if (png.isErr()) {
      return Result.err(
        new DocumentOcrError({
          code: "request_failed",
          message: "OCR page render failed",
          cause: png.error,
        }),
      );
    }
    const recognized = await spawnBinaryWorker({
      ...bounds,
      workerPath: resolveRuntimeWorkerPath({
        outputFile: RUNTIME_WORKER_FILES.ocrLocal,
        sourceDir: import.meta.dir,
        sourceFile: "ocr-local-worker.ts",
      }),
      args: [modelDir, "png", String(page.width), String(page.height)],
      stdin: new Blob([png.value.slice()]),
      maxOutputBytes: LIMITS.documentOcrPayloadMaxBytes,
    });
    if (recognized.isErr()) {
      return Result.err(
        new DocumentOcrError({
          code: "request_failed",
          message: "OCR page recognition failed",
          cause: recognized.error,
        }),
      );
    }
    total += recognized.value.byteLength;
    if (total > LIMITS.documentOcrPayloadMaxBytes) {
      return Result.err(
        new DocumentOcrError({
          code: "response_too_large",
          message: "OCR result exceeds the page geometry budget",
        }),
      );
    }
    const json = Result.try((): unknown =>
      JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(recognized.value),
      ),
    );
    const parsed = json.isOk() ? parseOcrPage(json.value) : null;
    if (
      !parsed ||
      parsed.width !== Math.max(1, Math.round(page.width)) ||
      parsed.height !== Math.max(1, Math.round(page.height))
    ) {
      return Result.err(
        new DocumentOcrError({
          code: "invalid_response",
          message: "OCR page geometry did not match the PDF",
        }),
      );
    }
    pages.push(parsed);
    return readNext();
  };
  return await readNext();
};
