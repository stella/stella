import { Result } from "better-result";

import { detached } from "@/lib/detached";
import { EOC_CLASS_NAME } from "@/lib/pdf/consts";
import type { RenderedPage, ShownPage } from "@/lib/pdf/pdf-context";
import {
  browserUnsupportedViewerError,
  PDFViewerError,
} from "@/lib/pdf/pdf-errors";
import { isPdfRenderCancellation } from "@/lib/pdf/pdf-renderer.logic";
import { getCanvasSize } from "@/lib/pdf/utils";
import { loadViewer } from "@/lib/pdf/viewer-loader";
import type { PageViewport } from "@/lib/pdf/viewer-loader";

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

/**
 * The words of a page, laid out once at the scale of `viewport`. A selection
 * ends when its nodes leave the document, so a page drawn at another size
 * keeps this layer and CSS scales it with the page.
 */
const createTextLayerElement = (viewport: PageViewport): HTMLDivElement => {
  const textLayerDiv = document.createElement("div");

  Object.assign(textLayerDiv.style, {
    height: `${viewport.height}px`,
    left: "0",
    lineHeight: "1",
    position: "absolute",
    top: "0",
    transform: `scale(calc(var(--total-scale-factor) / ${viewport.scale}))`,
    transformOrigin: "0 0",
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
  { proxy, text, viewport }: Pick<ShownPage, "proxy" | "text" | "viewport">,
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
          text.layer ? [] : proxy.lines(),
        ]);
        signal.throwIfAborted();
        let textLayerDiv = text.layer;
        if (!textLayerDiv) {
          textLayerDiv = createTextLayerElement(viewport);
          mountText({
            layer: textLayerDiv,
            lines,
            page: proxy,
            viewport,
            detached,
          });
          // Kept only once it holds every line: later redraws never refill it.
          text.layer = textLayerDiv;
        }
        return Result.ok({ canvas, textLayerDiv, viewport });
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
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
