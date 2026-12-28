import type { RefCallback } from "react";

import { useShallow } from "zustand/react/shallow";

import { SCROLL_AREA_VIEWPORT_SELECTOR } from "@/lib/pdf/consts";
import { usePDFStore } from "@/lib/pdf/pdf-context";

export const usePDFFitToWidth = (): RefCallback<HTMLDivElement> => {
  // The full document keeps the chosen zoom relative to the available
  // width. A zoomed preview keeps its own scale while its panel resizes.
  const [followWidth, updateContainerWidth] = usePDFStore(
    useShallow((s) => [
      s.fitToWidth === undefined || s.scaleOffset === 0,
      s.updateContainerWidth,
    ]),
  );

  return (container: HTMLDivElement | null) => {
    if (!container || !followWidth) {
      return undefined;
    }

    // Observe the ScrollArea viewport (the visible area),
    // not the content container. The content container's
    // width is determined by the PDF pages themselves,
    // creating a circular dependency.
    const viewport = container.closest<HTMLElement>(
      SCROLL_AREA_VIEWPORT_SELECTOR,
    );
    const observeTarget = viewport ?? container;

    // Every `observe` reports the current size once, and the viewer
    // re-attaches this ref whenever its page list changes, so the same
    // width arrives again and again. The store redraws pages only when the
    // width changes the scale.
    const observer = new ResizeObserver((entries) => {
      const entry = entries.at(-1);
      if (!entry) {
        return;
      }

      const containerWidth = entry.contentRect.width;
      if (containerWidth <= 0) {
        return;
      }

      updateContainerWidth(containerWidth);
    });

    observer.observe(observeTarget);

    return () => {
      observer.disconnect();
    };
  };
};
