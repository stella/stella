import { panic, Result } from "better-result";

import type { SubprocessError } from "@/api/lib/errors/tagged-errors";
import {
  generateImageThumbnail,
  isThumbnailableMimeType,
  THUMBNAIL_MAX_EDGE,
} from "@/api/lib/files/image-derivative";
import type {
  ImageDerivativeError,
  ImageThumbnailResult,
} from "@/api/lib/files/image-derivative";
import {
  PDF_WORKER_OPERATION,
  pdfWorkerPath,
} from "@/api/lib/files/pdf-worker-protocol";
import { LIMITS } from "@/api/lib/limits";
import { spawnBinaryWorker } from "@/api/lib/subprocess";
import { PDF_MIME_TYPE } from "@/api/mime-types";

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
  ImageDerivativeError | SubprocessError
>;

/**
 * The WebP thumbnail and blur placeholder of an unencrypted file, or null
 * for a type that has none. A PDF's first page is rendered in the PDF worker
 * (PDFium never parses upload bytes in this process) and then goes through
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
      const png = await spawnBinaryWorker({
        workerPath: pdfWorkerPath(),
        args: [PDF_WORKER_OPERATION.thumbnail],
        stdin: new Blob([new Uint8Array(bytes)]),
        timeoutMs: LIMITS.pdfThumbnailTimeoutMs,
        maxOutputBytes: FIRST_PAGE_PNG_MAX_BYTES,
        maxRssBytes: LIMITS.pdfThumbnailWorkerRssMaxBytes,
      });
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
