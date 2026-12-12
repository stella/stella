import { Result } from "better-result";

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
  /**
   * The drawn width in device pixels; the height follows the page, up to
   * `MAX_PREVIEW_ASPECT` times the width.
   */
  widthPx: number;
  signal: AbortSignal;
};

/**
 * Page 1 of a PDF as a PNG data URL, `widthPx` wide. Only page 1 is parsed.
 * Aborting settles it as CANCELLED at once, whatever PDF.js is doing, and
 * cancels a render; the document is destroyed on every exit.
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
  // Each PDF.js step races the abort: a loading task destroyed after the
  // worker handshake never settles its promise, so awaiting it alone could
  // hang. The loading task is destroyed once, below, on every exit.
  const abortion = Promise.withResolvers<never>();
  const onAbort = () => {
    renderTask?.cancel();
    abortion.reject(signal.reason);
  };
  signal.addEventListener("abort", onAbort, { once: true });
  const unlessAborted = async <T>(step: Promise<T>): Promise<T> =>
    await Promise.race([step, abortion.promise]);

  const rendered = await Result.tryPromise({
    try: async () => {
      const document = await unlessAborted(loadingTask.promise);
      const page = await unlessAborted(document.getPage(1));
      const { width, height } = page.getViewport({ scale: 1 });
      if (!(width > 0 && height > 0)) {
        return Result.err(
          new PDFViewerError({
            code: "NO_RENDERABLE_PAGES",
            message: "The PDF's first page has no area",
          }),
        );
      }
      // The page is drawn at the card's width. The card shows its top, so
      // the canvas of a very tall page stops at this many widths: PDF.js
      // draws the page from its top and the canvas clips the rest.
      const viewport = page.getViewport({ scale: widthPx / width });
      const canvas = window.document.createElement("canvas");
      canvas.width = Math.round(viewport.width);
      canvas.height = Math.min(
        Math.round(viewport.height),
        Math.round(widthPx * MAX_PREVIEW_ASPECT),
      );
      renderTask = page.render({ canvas, viewport });
      await unlessAborted(renderTask.promise);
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
