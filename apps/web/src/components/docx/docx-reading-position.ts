import { createContext } from "react";

import { fitWidthZoom } from "@stll/folio-core/paged-layout/fitWidthZoom";

import { cssPixels } from "@/components/collection-toolbar.logic";
import { useInspectorCommandStore } from "@/components/inspector/inspector-command-store";

import {
  afterDocxFontLayout,
  docxFontsLoading,
  keepDocxPassage,
} from "./docx-font-layout";

export type DocxReadingPosition = { page: number; fraction: number } | number;

const rootSelector = "[data-folio-scroll]";
const pageSelector = ".layout-page[data-page-number]";

const visibleRoot = (container: HTMLElement) => {
  const root = container.querySelector<HTMLElement>(rootSelector);
  return root?.isConnected &&
    root.clientHeight > 0 &&
    getComputedStyle(root).visibility === "visible"
    ? root
    : null;
};

/** The first page crossing the top of the reader. Offscreen pages keep
 * their shells, so even a long document needs only logarithmically many reads. */
export const readDocxPosition = (
  container: HTMLElement,
): DocxReadingPosition | undefined => {
  const root = visibleRoot(container);
  if (!root) {
    return undefined;
  }
  const pages = root.querySelector(pageSelector)?.parentElement?.children;
  if (!pages) {
    return undefined;
  }
  const top = root.getBoundingClientRect().top + root.clientTop;
  let low = 0;
  let high = pages.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    const page = pages.item(mid);
    if (!page) {
      return undefined;
    }
    if (page.getBoundingClientRect().bottom <= top) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  const page = pages.item(low);
  if (!page?.matches(pageSelector)) {
    return undefined;
  }
  const box = page.getBoundingClientRect();
  if (box.height <= 0) {
    return undefined;
  }
  // Negative fractions describe the leading margin or a gap before the page.
  const offset = top - box.top;
  return { page: low, fraction: offset / box.height };
};

const requested = (fieldId: string) => {
  const { pendingBlockScroll, pendingDocxComment, pendingDocxPlace } =
    useInspectorCommandStore.getState();
  return (
    pendingBlockScroll?.tabId === fieldId ||
    pendingDocxComment?.tabId === fieldId ||
    pendingDocxPlace?.tabId === fieldId
  );
};

// A reused editor can already be visible at its previous width. Folio fits
// that editor on resize and anchors the center. Keep the top anchored across
// that one scale change, without replaying it on unrelated layout mutations.
const pendingFitWidth = (root: HTMLElement, first: HTMLElement) => {
  const pageWidth = cssPixels(first.style.width);
  if (!(pageWidth > 0)) {
    return undefined;
  }
  const { zoom } = fitWidthZoom({
    offsetWidth: root.offsetWidth,
    clientWidth: root.clientWidth,
    pageWidth,
    reservedEdge: 0,
  });
  const width = first.getBoundingClientRect().width;
  return zoom !== null && Math.abs(width / pageWidth - zoom) > 0.005
    ? width
    : undefined;
};

/** Folio hides the provisional pages until it has applied the first fit.
 * Wait for that paint, and give any navigation request precedence. */
export const restoreDocxPosition = (
  container: HTMLElement,
  fieldId: string,
  position: DocxReadingPosition | undefined,
  {
    fitToWidth = true,
    onMissingPage,
  }: { fitToWidth?: boolean; onMissingPage?: () => void } = {},
) => {
  if (position === undefined) {
    return undefined;
  }
  const existing = visibleRoot(container);
  const first = existing?.querySelector<HTMLElement>(pageSelector);
  const beforeFit =
    fitToWidth && existing && first
      ? pendingFitWidth(existing, first)
      : undefined;
  let applied = false;
  const restore = () => {
    if (requested(fieldId)) {
      return false;
    }
    const root = visibleRoot(container);
    if (!root) {
      return false;
    }
    const pages = root.querySelector(pageSelector)?.parentElement?.children;
    if (!pages || pages.length === 0) {
      return false;
    }
    if (applied && pages.item(0)?.getBoundingClientRect().width === beforeFit) {
      return false;
    }
    let top: number;
    if (typeof position === "number") {
      top = position;
    } else {
      const page = pages.item(position.page);
      if (!page?.matches(pageSelector)) {
        // A visible layout has all page shells, even when virtualized.
        root.scrollTop = 0;
        if (!docxFontsLoading(root.ownerDocument)) {
          onMissingPage?.();
        }
        return true;
      }
      const rect = page.getBoundingClientRect();
      if (rect.height <= 0) {
        return false;
      }
      top =
        root.scrollTop +
        rect.top -
        root.getBoundingClientRect().top -
        root.clientTop +
        position.fraction * rect.height;
    }
    root.scrollTop = Math.max(0, top);
    if (!applied && beforeFit !== undefined) {
      applied = true;
      return false;
    }
    return true;
  };
  const keepPage = () =>
    afterDocxFontLayout(container, () => {
      restore();
      return undefined;
    });
  if (restore()) {
    return keepPage();
  }
  let stopFonts: (() => void) | undefined;
  const retry = () => {
    if (restore()) {
      stop();
      stopFonts = keepPage();
    }
  };
  const observer = new MutationObserver(retry);
  const unsubscribe = useInspectorCommandStore.subscribe(retry);
  const stop = () => {
    observer.disconnect();
    unsubscribe();
    container.removeEventListener("pointerdown", stop, true);
    container.removeEventListener("wheel", stop, true);
    container.removeEventListener("touchstart", stop, true);
    container.removeEventListener("keydown", stop, true);
  };
  container.addEventListener("pointerdown", stop, true);
  container.addEventListener("wheel", stop, true);
  container.addEventListener("touchstart", stop, true);
  container.addEventListener("keydown", stop, true);
  observer.observe(container, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["style", "inert"],
  });
  return () => {
    stop();
    stopFonts?.();
  };
};

// A host survives both slot moves and replacements of the keyed editor inside
// the same slot. A successful passage jump ends this opening before the store
// clears its command. A miss releases the waiting return instead.
export const createDocxReadingPlace = (container: HTMLElement) => {
  let reopen: (() => ReturnType<typeof restoreDocxPosition>) | undefined;
  let last: DocxReadingPosition | undefined;
  let stop: (() => void) | undefined;
  const cancel = () => {
    stop?.();
    stop = undefined;
  };
  const mounted = () => {
    cancel();
    stop = reopen?.();
  };
  return {
    attach: (
      fieldId: string,
      position: DocxReadingPosition | undefined,
      fit = true,
      report?: (position: DocxReadingPosition) => void,
    ) => {
      last = position;
      reopen = () =>
        restoreDocxPosition(container, fieldId, last, {
          fitToWidth: fit,
          onMissingPage: () => {
            // Starting at zero produces no scroll event to replace the saved page.
            last = 0;
            report?.(0);
          },
        });
      mounted();
      return () => {
        cancel();
        reopen = undefined;
      };
    },
    // A pane swap can detach the old slot before the new one registers.
    // The host belongs to this file and outlives both slots.
    beforeMove: () => readDocxPosition(container) ?? last,
    remember: (position: DocxReadingPosition) => {
      last = position;
    },
    mounted,
    navigated: (reveal?: () => void) => {
      cancel();
      if (reveal) {
        stop = keepDocxPassage(container, reveal);
      }
    },
  };
};

export const DocxReadingPlaceContext = createContext<ReturnType<
  typeof createDocxReadingPlace
> | null>(null);
