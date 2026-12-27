import { useInspectorCommandStore } from "@/components/inspector/inspector-command-store";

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
  const { pendingBlockScroll, pendingDocxComment } =
    useInspectorCommandStore.getState();
  return (
    pendingBlockScroll?.tabId === fieldId ||
    pendingDocxComment?.tabId === fieldId
  );
};

/** Folio hides the provisional pages until it has applied the first fit.
 * Wait for that paint, and give any navigation request precedence. */
export const restoreDocxPosition = (
  container: HTMLElement,
  fieldId: string,
  position: DocxReadingPosition | undefined,
) => {
  if (position === undefined || requested(fieldId)) {
    return undefined;
  }
  const restore = () => {
    const root = visibleRoot(container);
    if (!root) {
      return false;
    }
    const pages = root.querySelector(pageSelector)?.parentElement?.children;
    if (!pages || pages.length === 0) {
      return false;
    }
    let top: number;
    if (typeof position === "number") {
      top = position;
    } else {
      const page = pages.item(position.page);
      if (!page?.matches(pageSelector)) {
        return false;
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
    return true;
  };
  if (restore()) {
    return undefined;
  }
  const observer = new MutationObserver(() => {
    if (requested(fieldId) || restore()) {
      stop();
    }
  });
  const unsubscribe = useInspectorCommandStore.subscribe(() => {
    if (requested(fieldId)) {
      stop();
    }
  });
  const stop = () => {
    observer.disconnect();
    unsubscribe();
    container.removeEventListener("wheel", stop, true);
    container.removeEventListener("touchstart", stop, true);
    container.removeEventListener("keydown", stop, true);
  };
  container.addEventListener("wheel", stop, true);
  container.addEventListener("touchstart", stop, true);
  container.addEventListener("keydown", stop, true);
  observer.observe(container, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["style", "inert"],
  });
  return stop;
};
