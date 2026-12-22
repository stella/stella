import { Result } from "better-result";

import { PDFViewerError } from "@/lib/pdf/pdf-errors";
import type {
  PreviewRequest,
  PreviewResponse,
} from "@/lib/pdf/pdf-preview-protocol";

const cancelled = () =>
  new PDFViewerError({ code: "CANCELLED", message: "Preview cancelled" });

/** Terminating the worker interrupts even a synchronous parse or raster. */
export const renderPdfFirstPagePreview = async ({
  file,
  widthPx,
  signal,
}: PreviewRequest & { signal: AbortSignal }): Promise<
  Result<string, PDFViewerError>
> => {
  if (signal.aborted) {
    return Result.err(cancelled());
  }
  return await Result.tryPromise({
    try: async () => {
      const worker = new Worker(
        new URL("../../workers/pdf-preview-worker.ts", import.meta.url),
        { type: "module" },
      );
      const response = Promise.withResolvers<PreviewResponse>();
      const abort = () => response.reject(cancelled());
      try {
        signal.addEventListener("abort", abort, { once: true });
        worker.addEventListener(
          "message",
          (event: MessageEvent<PreviewResponse>) =>
            response.resolve(event.data),
        );
        worker.addEventListener("error", (event) => response.reject(event));
        worker.addEventListener("messageerror", (event) =>
          response.reject(event),
        );
        worker.postMessage({ file, widthPx } satisfies PreviewRequest, []);
        const page = await response.promise;
        if (page.status === "error") {
          return Result.err(
            new PDFViewerError({
              code: page.code,
              message: "Could not draw the PDF's first page",
            }),
          );
        }
        const canvas = document.createElement("canvas");
        canvas.width = page.width;
        canvas.height = page.height;
        const context = canvas.getContext("2d");
        if (!context) {
          return Result.err(
            new PDFViewerError({
              code: "LOAD_FAILED",
              message: "Cannot create the PDF preview canvas",
            }),
          );
        }
        const image = context.createImageData(page.width, page.height);
        image.data.set(page.pixels);
        context.putImageData(image, 0, 0);
        return Result.ok(canvas.toDataURL());
      } finally {
        signal.removeEventListener("abort", abort);
        worker.terminate();
      }
    },
    catch: (cause) =>
      cause instanceof PDFViewerError
        ? cause
        : new PDFViewerError({
            code: "LOAD_FAILED",
            message: "Could not draw the PDF's first page",
            cause,
          }),
  }).then((result) => (result.isErr() ? result : result.value));
};
