import { Result } from "better-result";

import { detached } from "@/lib/detached";
import { destroyPDFDocument } from "@/lib/pdf/pdf-cleanup";
import {
  browserUnsupportedViewerError,
  parsePasswordException,
  PDFViewerError,
} from "@/lib/pdf/pdf-errors";
import { isPdfRenderCancellation } from "@/lib/pdf/pdf-renderer.logic";
import { loadPdfjs } from "@/lib/pdf/pdfjs-loader";
import type { RenderTask } from "@/lib/pdf/pdfjs-loader";

const MAX_PREVIEW_ASPECT = 4;

type RenderPdfFirstPagePreviewOptions = {
  file: Blob;
  /** The drawn width in device pixels; the height follows the page. */
  widthPx: number;
  signal: AbortSignal;
};

/**
 * Page 1 of a PDF as a PNG data URL, `widthPx` wide. Only page 1 is parsed.
 * Aborting cancels the load or render; the document is destroyed on every
 * exit.
 */
export const renderPdfFirstPagePreview = async ({
  file,
  widthPx,
  signal,
}: RenderPdfFirstPagePreviewOptions): Promise<
  Result<string, PDFViewerError>
> => {
  const pdfjs = await loadPdfjs();
  if (pdfjs.isErr()) {
    return Result.err(browserUnsupportedViewerError(pdfjs.error));
  }
  const {
    AbortException,
    getDocument,
    PasswordResponses,
    RenderingCancelledException,
  } = pdfjs.value;

  const data = await Result.tryPromise({
    try: async () => await file.arrayBuffer(),
    catch: (cause) =>
      new PDFViewerError({
        code: "LOAD_FAILED",
        message: "Could not read the PDF",
        cause,
      }),
  });
  if (data.isErr()) {
    return Result.err(data.error);
  }
  if (signal.aborted) {
    return Result.err(
      new PDFViewerError({ code: "CANCELLED", message: "Preview cancelled" }),
    );
  }

  const loadingTask = getDocument({ data: data.value });
  let renderTask: RenderTask | null = null;
  // Destroying the loading task also stops a document still being parsed.
  const onAbort = () => {
    renderTask?.cancel();
    detached(loadingTask.destroy(), "pdf-first-page-preview.abort");
  };
  signal.addEventListener("abort", onAbort, { once: true });

  const rendered = await Result.tryPromise({
    try: async () => {
      const document = await loadingTask.promise;
      signal.throwIfAborted();
      const page = await document.getPage(1);
      signal.throwIfAborted();
      const { width, height } = page.getViewport({ scale: 1 });
      if (!(width > 0 && height > 0)) {
        return Result.err(
          new PDFViewerError({
            code: "NO_RENDERABLE_PAGES",
            message: "The PDF's first page has no area",
          }),
        );
      }
      // The card shows the page's top; a very tall page is drawn no taller
      // than this many card widths, so its canvas stays small.
      const scale = Math.min(
        widthPx / width,
        (widthPx * MAX_PREVIEW_ASPECT) / height,
      );
      const viewport = page.getViewport({ scale });
      const canvas = window.document.createElement("canvas");
      canvas.width = Math.round(viewport.width);
      canvas.height = Math.round(viewport.height);
      renderTask = page.render({ canvas, viewport });
      await renderTask.promise;
      return Result.ok(canvas.toDataURL());
    },
    catch: (cause) => {
      if (
        signal.aborted ||
        isPdfRenderCancellation(cause, {
          AbortException,
          RenderingCancelledException,
        })
      ) {
        return new PDFViewerError({
          code: "CANCELLED",
          message: "Preview cancelled",
          cause,
        });
      }
      const password = parsePasswordException(cause, PasswordResponses);
      if (password !== null) {
        return new PDFViewerError({ ...password, cause });
      }
      return new PDFViewerError({
        code: "LOAD_FAILED",
        message: "Could not draw the PDF's first page",
        cause,
      });
    },
  }).then(Result.flatten);

  signal.removeEventListener("abort", onAbort);
  await destroyPDFDocument({ loadingTask, attachmentLoadingTasks: [] });
  return rendered;
};
