import { Result } from "better-result";

const PAGES_PER_BATCH = 16;

export type PdfBatch = {
  start: number;
  pages: readonly { width: number; height: number }[];
};

type LayoutOptions = {
  pdf: {
    readonly pageCount: number;
    width: (index: number) => number;
    height: (index: number) => number;
    free: () => void;
  };
  append: (batch: PdfBatch, painted: () => void, total: number) => void;
  ready: () => void;
  failed: (error: unknown) => void;
  schedule?: (next: () => void) => () => void;
};

const defer = (next: () => void) => {
  const timer = window.setTimeout(next, 0);
  return () => window.clearTimeout(timer);
};

/** Owns the Darkline handle until the view leaves. Append only measured
 * pages, so later batches never shift an existing search or zoom target. */
export const startPdfLayout = ({
  pdf,
  append,
  ready,
  failed,
  schedule = defer,
}: LayoutOptions) => {
  let phase: "opening" | "reading" | "stopped" = "opening";
  let cancel: (() => void) | undefined;
  let start = 0;
  let total = 0;
  const painted = () => {
    if (phase === "opening") {
      phase = "reading";
      ready();
      if (start < total) {
        cancel = schedule(measure);
      }
    }
  };
  const measure = () => {
    if (phase === "stopped") {
      return;
    }
    const result = Result.try(() => {
      if (start === 0) {
        total = pdf.pageCount;
      }
      const end = Math.min(total, start + (start === 0 ? 1 : PAGES_PER_BATCH));
      const pages = [];
      for (let index = start; index < end; index += 1) {
        const width = pdf.width(index);
        const height = pdf.height(index);
        if (
          !Number.isFinite(width) ||
          !Number.isFinite(height) ||
          width <= 0 ||
          height <= 0
        ) {
          return null;
        }
        pages.push({ width, height });
      }
      return pages.length === 0 ? null : { start, pages };
    });
    if (result.isErr() || result.value === null) {
      phase = "stopped";
      failed(result.isErr() ? result.error : "Cannot measure PDF pages");
      return;
    }
    start += result.value.pages.length;
    append(result.value, painted, total);
    if (result.value.start > 0 && start < total) {
      cancel = schedule(measure);
    }
  };
  measure();
  return () => {
    phase = "stopped";
    cancel?.();
    pdf.free();
  };
};

type PagePosition = {
  count: number;
  top: (index: number) => number;
  viewport: number;
  offset: number;
  extent: number;
};

/** Pages have different heights. Search the mounted page tops for the
 * viewport centre, pinning short first and last pages at the scroll limits. */
export const visiblePdfPage = ({
  count,
  top,
  viewport,
  offset,
  extent,
}: PagePosition) => {
  if (offset <= 0 || count <= 1) {
    return 1;
  }
  if (offset + viewport >= extent - 1) {
    return count;
  }
  const centre = offset + viewport / 2;
  let low = 0;
  let high = count;
  while (low + 1 < high) {
    const mid = Math.floor((low + high) / 2);
    if (top(mid) <= centre) {
      low = mid;
    } else {
      high = mid;
    }
  }
  return low + 1;
};
