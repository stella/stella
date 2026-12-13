import type { PDFDocument } from "@/lib/pdf/pdf-loader";

const PAGE_GAP = 8;
export const PDF_BANNER_HEIGHT = 36;

// Only paths to pages differing from the estimate need nodes. Subtree sums
// stay in PDF units so zooming never has to revisit measured pages.
type Correction = {
  delta: number;
  width: number;
  banners: number;
  left?: Correction | undefined;
  right?: Correction | undefined;
};

type Measurement = {
  pageNumber: number;
  delta: number;
  width: number;
  banners: number;
};

const measure = (
  node: Correction | undefined,
  range: { first: number; last: number },
  measurement: Measurement,
): Correction => {
  const { first, last } = range;
  if (first === last) {
    return measurement;
  }
  const middle = Math.floor((first + last) / 2);
  const left =
    measurement.pageNumber <= middle
      ? measure(node?.left, { first, last: middle }, measurement)
      : node?.left;
  const right =
    measurement.pageNumber > middle
      ? measure(node?.right, { first: middle + 1, last }, measurement)
      : node?.right;
  return {
    left,
    right,
    delta: (left?.delta ?? 0) + (right?.delta ?? 0),
    banners: (left?.banners ?? 0) + (right?.banners ?? 0),
    width: Math.max(left?.width ?? 0, right?.width ?? 0),
  };
};

export class PDFLayout {
  readonly #document: PDFDocument;
  readonly #root: Correction | undefined;

  constructor(document: PDFDocument, root?: Correction) {
    this.#document = document;
    this.#root = root;
  }

  withPage(pageId: string, dimensions: PDFDocument["firstPageDimensions"]) {
    const { firstPageDimensions, pageCount, attachmentLabels } = this.#document;
    const delta =
      dimensions.originalHeight - firstPageDimensions.originalHeight;
    const width = dimensions.originalWidth;
    const banners = Number(attachmentLabels.has(pageId));
    if (!delta && width <= firstPageDimensions.originalWidth && !banners) {
      return this;
    }
    const pageNumber = this.#document.getPageNumberForId(pageId);
    if (pageNumber === undefined) {
      return this;
    }
    return new PDFLayout(
      this.#document,
      measure(
        this.#root,
        { first: 1, last: pageCount },
        {
          pageNumber,
          delta,
          width,
          banners,
        },
      ),
    );
  }

  geometry(scale: number) {
    const { firstPageDimensions, pageCount } = this.#document;
    const stride = firstPageDimensions.originalHeight * scale + PAGE_GAP;
    const extra = (node: Correction | undefined) =>
      node ? node.delta * scale + node.banners * PDF_BANNER_HEIGHT : 0;
    const top = (pageNumber: number) => {
      if (pageNumber > pageCount) {
        return pageCount * stride + extra(this.#root);
      }
      let offset = (pageNumber - 1) * stride;
      let first = 1;
      let last = pageCount;
      let node = this.#root;
      while (node && first < last) {
        const middle = Math.floor((first + last) / 2);
        if (pageNumber <= middle) {
          last = middle;
          node = node.left;
        } else {
          offset += extra(node.left);
          first = middle + 1;
          node = node.right;
        }
      }
      return offset;
    };
    const pageAt = (offset: number) => {
      let first = 1;
      let last = pageCount;
      let node = this.#root;
      let remaining = Math.max(0, offset);
      while (node && first < last) {
        const middle = Math.floor((first + last) / 2);
        const leftHeight = (middle - first + 1) * stride + extra(node.left);
        if (remaining < leftHeight) {
          last = middle;
          node = node.left;
        } else {
          remaining -= leftHeight;
          first = middle + 1;
          node = node.right;
        }
      }
      return Math.min(last, first + Math.floor(remaining / stride));
    };
    return {
      top,
      pageAt,
      height: pageCount * stride + extra(this.#root),
      width:
        Math.max(firstPageDimensions.originalWidth, this.#root?.width ?? 0) *
        scale,
    };
  }
}
