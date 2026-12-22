import { panic, Result, type UnhandledException } from "better-result";

import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";

import type { SubprocessError } from "@/api/lib/errors/tagged-errors";
import {
  hasNativePdfWorker,
  renderDarklinePage,
} from "@/api/lib/files/darkline";
import {
  generateImageThumbnail,
  isThumbnailableMimeType,
  THUMBNAIL_MAX_EDGE,
} from "@/api/lib/files/image-derivative";
import type {
  ImageDerivativeError,
  ImageThumbnailResult,
} from "@/api/lib/files/image-derivative";
import { pdfRenderBudget } from "@/api/lib/files/pdf-render-budget";
import {
  PDF_WORKER_OPERATION,
  pdfWorkerPath,
} from "@/api/lib/files/pdf-worker-protocol";
import { LIMITS } from "@/api/lib/limits";
import { admitWork, WorkRefusal } from "@/api/lib/load/work-admission";
import { readProcessMemoryLimit } from "@/api/lib/observability/process-memory-limit";
import { spawnBinaryWorker } from "@/api/lib/subprocess";

const FILE_THUMBNAIL_SOURCE = {
  image: "image",
  pdfFirstPage: "pdf-first-page",
} as const;

type FileThumbnailSource =
  (typeof FILE_THUMBNAIL_SOURCE)[keyof typeof FILE_THUMBNAIL_SOURCE];

/** What a file's thumbnail is drawn from, or null when it gets none. */
const fileThumbnailSource = (mimeType: string): FileThumbnailSource | null => {
  if (isThumbnailableMimeType(mimeType)) {
    return FILE_THUMBNAIL_SOURCE.image;
  }
  return mimeType === PDF_MIME_TYPE ? FILE_THUMBNAIL_SOURCE.pdfFirstPage : null;
};

// An RGB PNG of a page at most THUMBNAIL_MAX_EDGE square, with room for the
// PNG framing; deflate never grows it past the raw pixels by much.
const FIRST_PAGE_PNG_MAX_BYTES = THUMBNAIL_MAX_EDGE * THUMBNAIL_MAX_EDGE * 4;

type FileThumbnailResult = Result<
  ImageThumbnailResult | null,
  ImageDerivativeError | SubprocessError | UnhandledException | WorkRefusal
>;

/**
 * A PDF's first page as a PNG, rendered in the PDF worker under the
 * process's `pdf-render` work pool, like every other PDF worker render: one
 * worker at a time, each started only when the container has room for its
 * ceiling (`pdf-render-budget.ts`). A refusal is a `WorkRefusal`; the file
 * then gets no thumbnail.
 */
const renderFirstPage = async (
  bytes: Uint8Array,
): Promise<
  Result<Uint8Array, SubprocessError | UnhandledException | WorkRefusal>
> => {
  const admitted = await admitWork({
    pool: "pdf-render",
    kind: "pdf-first-page-thumbnail",
    bytes: bytes.byteLength,
    run: async ({ signal }) => {
      // Read as the render starts: the parent's RSS is what it is now.
      const budget = pdfRenderBudget({
        limit: readProcessMemoryLimit(),
        parentRssBytes: process.memoryUsage.rss(),
      });
      if (budget === null) {
        return Result.err(
          new WorkRefusal({
            message:
              "The container has too little memory left for a first-page render now",
            reason: "memory",
            retryAfterMs: 0,
          }),
        );
      }
      const options = {
        stdin: new Blob([new Uint8Array(bytes)]),
        timeoutMs: LIMITS.pdfThumbnailTimeoutMs,
        signal,
        maxRssBytes: Math.min(
          LIMITS.pdfThumbnailWorkerRssMaxBytes,
          budget.workerRssMaxBytes,
        ),
      };
      return hasNativePdfWorker()
        ? await renderDarklinePage({
            ...options,
            page: 1,
            edge: THUMBNAIL_MAX_EDGE,
          })
        : await spawnBinaryWorker({
            ...options,
            workerPath: pdfWorkerPath(),
            args: [PDF_WORKER_OPERATION.thumbnail],
            maxOutputBytes: FIRST_PAGE_PNG_MAX_BYTES,
          });
    },
  });
  return Result.isError(admitted) ? Result.err(admitted.error) : admitted.value;
};

/**
 * The WebP thumbnail and blur placeholder of an unencrypted file, or null
 * for a type that has none. A PDF's first page is rendered in the PDF worker
 * (the renderer runs outside this process) and then goes through
 * the same image pipeline as an uploaded image.
 */
export const generateFileThumbnail = async ({
  bytes,
  mimeType,
}: {
  bytes: Uint8Array;
  mimeType: string;
}): Promise<FileThumbnailResult> => {
  const source = fileThumbnailSource(mimeType);
  if (source === null) {
    return Result.ok(null);
  }
  switch (source) {
    case FILE_THUMBNAIL_SOURCE.image:
      return await generateImageThumbnail(bytes);
    case FILE_THUMBNAIL_SOURCE.pdfFirstPage: {
      const png = await renderFirstPage(bytes);
      if (Result.isError(png)) {
        return Result.err(png.error);
      }
      return await generateImageThumbnail(png.value);
    }
    default:
      source satisfies never;
      return panic(`Unhandled thumbnail source: ${String(source)}`);
  }
};
