import { Result } from "better-result";

import { detached } from "@/lib/detached";
import { EOC_CLASS_NAME } from "@/lib/pdf/consts";
import type { RenderedPage } from "@/lib/pdf/pdf-context";
import {
  browserUnsupportedViewerError,
  PDFViewerError,
} from "@/lib/pdf/pdf-errors";
import { isPdfRenderCancellation } from "@/lib/pdf/pdf-renderer.logic";
import { getCanvasSize } from "@/lib/pdf/utils";
import { loadViewer } from "@/lib/pdf/viewer-loader";
import type { PageViewport, PDFPageProxy } from "@/lib/pdf/viewer-loader";

import { mountText } from "./viewer-text";

const createCanvasElement = (viewport: PageViewport): HTMLCanvasElement => {
  const canvas = document.createElement("canvas");

  Object.assign(canvas.style, {
    contain: "content",
    insetInlineStart: "0",
    position: "absolute",
    top: "0",
    transformOrigin: "top left",
  });

  const canvasSize = getCanvasSize(viewport);
  canvas.width = canvasSize.width;
  canvas.height = canvasSize.height;
  Object.assign(canvas.style, {
    height: "100%",
    width: "100%",
  });

  return canvas;
};

const createTextLayerElement = (viewport: PageViewport): HTMLDivElement => {
  const textLayerDiv = document.createElement("div");

  Object.assign(textLayerDiv.style, {
    height: `${viewport.height}px`,
    inset: "0",
    lineHeight: "1",
    position: "absolute",
    width: `${viewport.width}px`,
  });

  const eoc = createEndOfContent();
  textLayerDiv.append(eoc);

  return textLayerDiv;
};

const createEndOfContent = () => {
  const eoc = document.createElement("div");

  eoc.className = EOC_CLASS_NAME;
  Object.assign(eoc.style, {
    cursor: "text",
    display: "none",
    height: "100%",
    position: "absolute",
    top: "0",
    userSelect: "none",
    width: "100%",
    zIndex: "0",
  });

  return eoc;
};

export const renderPage = async (
  proxy: PDFPageProxy,
  viewport: PageViewport,
  signal: AbortSignal,
): Promise<Result<RenderedPage, PDFViewerError>> =>
  await Result.tryPromise({
    try: async (): Promise<Result<RenderedPage, PDFViewerError>> => {
      const viewer = await loadViewer();
      if (viewer.isErr()) {
        return Result.err(browserUnsupportedViewerError(viewer.error));
      }
      signal.throwIfAborted();

      if (proxy.destroyed) {
        return Result.err(
          new PDFViewerError({
            code: "LOAD_FAILED",
            message: "Page proxy is destroyed",
          }),
        );
      }

      const canvas = createCanvasElement(viewport);
      const textLayerDiv = createTextLayerElement(viewport);

      const ctx = canvas.getContext("2d");
      if (ctx) {
        ctx.globalCompositeOperation = "source-over";
      }

      const renderTask = proxy.render({
        canvas,
        viewport,
      });
      const onAbort = () => renderTask.cancel();
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        const [, lines] = await Promise.all([
          renderTask.promise,
          proxy.lines(),
        ]);
        signal.throwIfAborted();
        mountText({
          layer: textLayerDiv,
          lines,
          page: proxy,
          viewport,
          detached,
        });
      } finally {
        signal.removeEventListener("abort", onAbort);
      }

      return Result.ok({
        canvas,
        textLayerDiv,
        viewport,
      });
    },
    catch: (err) =>
      isPdfRenderCancellation(err, null)
        ? new PDFViewerError({
            code: "CANCELLED",
            message: "Rendering cancelled",
            cause: err,
          })
        : new PDFViewerError({
            code: "LOAD_FAILED",
            message:
              err instanceof Error ? err.message : "Failed to render page",
            cause: err,
          }),
  }).then(Result.flatten);
