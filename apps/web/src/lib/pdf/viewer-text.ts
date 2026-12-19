import { Result } from "better-result";

import type { createDetached } from "@stll/errors";

import type { PageViewport, PDFPageProxy } from "./viewer-loader";
import type { ViewerLine } from "./viewer-protocol";

const viewports = new WeakMap<Element, PageViewport>();

/** Keep the physical location when the stored text uses a different line order. */
export const selectionPoint = (layer: Element, range: Range) => {
  const viewport = viewports.get(layer);
  if (!viewport) {
    return undefined;
  }
  const bounds = layer.getBoundingClientRect();
  if (!bounds.width || !bounds.height) {
    return undefined;
  }
  for (const rect of range.getClientRects()) {
    if (
      rect.width <= 0 ||
      rect.height <= 0 ||
      rect.bottom <= bounds.top ||
      rect.top >= bounds.bottom ||
      rect.right <= bounds.left ||
      rect.left >= bounds.right
    ) {
      continue;
    }
    const [x, y] = viewport.convertToPdfPoint(
      ((rect.left + Math.min(1, rect.width / 2) - bounds.left) *
        viewport.width) /
        bounds.width,
      ((rect.top + rect.height / 2 - bounds.top) * viewport.height) /
        bounds.height,
    );
    if (x !== undefined && y !== undefined) {
      return { x, y };
    }
  }
  return undefined;
};

// A real text node for each line preserves browser selection across pages,
// keyboard access and the viewer's existing Range-based annotation controls.
export const mountText = ({
  layer,
  lines,
  page,
  viewport,
  detached,
}: {
  layer: HTMLDivElement;
  lines: ViewerLine[];
  page: PDFPageProxy;
  viewport: PageViewport;
  detached: ReturnType<typeof createDetached>;
}) => {
  viewports.set(layer, viewport);
  const { scale } = viewport;
  const nodes: Text[] = [];
  const measure = layer.ownerDocument.createElement("canvas").getContext("2d");
  if (measure) {
    measure.font = "16px serif";
  }
  for (const { text, x, y, width, height, angle } of lines) {
    const span = layer.ownerDocument.createElement("span");
    const node = layer.ownerDocument.createTextNode(text);
    nodes.push(node);
    span.append(node);
    span.dir = "auto";
    const length = measure?.measureText(text).width ?? width;
    Object.assign(span.style, {
      position: "absolute",
      whiteSpace: "pre",
      color: "transparent",
      cursor: "text",
      font: "16px/16px serif",
      left: `${x * scale}px`,
      top: `${y * scale}px`,
      transformOrigin: "0 0",
      transform: `rotate(${angle}rad) scale(${
        length > 0 ? (width * scale) / length : 1
      },${(height * scale) / 16}) translate(-50%,-50%)`,
    });
    layer.append(span, layer.ownerDocument.createElement("br"));
  }
  const position = (index: number) => {
    let offset = index;
    for (const node of nodes) {
      if (offset <= node.length) {
        return { node, offset };
      }
      offset -= node.length;
    }
    return null;
  };
  let down: MouseEvent | null = null;
  layer.addEventListener("mousedown", (event) => {
    down =
      event.button === 0 && event.detail === 1 && !event.shiftKey
        ? event
        : null;
  });
  layer.addEventListener("mouseup", (event) => {
    const from = down;
    down = null;
    if (
      !from ||
      Math.hypot(event.clientX - from.clientX, event.clientY - from.clientY) < 3
    ) {
      return;
    }
    const selection = layer.ownerDocument.getSelection();
    if (
      !selection ||
      !layer.contains(selection.anchorNode) ||
      !layer.contains(selection.focusNode)
    ) {
      return;
    }
    const { anchorNode, focusNode, anchorOffset, focusOffset } = selection;
    const rect = layer.getBoundingClientRect();
    const caret = async (e: MouseEvent) =>
      await page.caret(
        ((e.clientX - rect.left) * viewport.width) / rect.width / scale,
        ((e.clientY - rect.top) * viewport.height) / rect.height / scale,
      );
    // Keep the browser range if the page closes or another gesture wins the race.
    const refine = async () => {
      const [a, b] = await Promise.all([caret(from), caret(event)]);
      if (
        a === b ||
        !layer.isConnected ||
        down ||
        selection.anchorNode !== anchorNode ||
        selection.focusNode !== focusNode ||
        selection.anchorOffset !== anchorOffset ||
        selection.focusOffset !== focusOffset
      ) {
        return;
      }
      const start = position(a);
      const end = position(b);
      if (start && end) {
        selection.setBaseAndExtent(
          start.node,
          start.offset,
          end.node,
          end.offset,
        );
      }
    };
    const refineWhileOpen = async () => {
      const result = await Result.tryPromise(refine);
      if (result.isErr() && !page.destroyed) {
        await Promise.reject(
          result.error.cause instanceof Error
            ? result.error.cause
            : result.error,
        );
      }
    };
    detached(refineWhileOpen(), "pdf-viewer.caret");
  });
};
