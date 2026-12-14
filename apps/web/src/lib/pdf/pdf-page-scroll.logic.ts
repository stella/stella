import type { PDFScrollTo } from "@/lib/pdf/pdf-context";
import { toPDFSearchViewportBox } from "@/lib/pdf/pdf-search";
import type { PDFSearchBox } from "@/lib/pdf/pdf-search";
import { getCenteredSearchMatchScrollTop } from "@/lib/search-match-navigation";

type DocumentMarkScrollOptions = {
  pageTop: number;
  boxes: readonly PDFSearchBox[];
  viewport: Parameters<typeof toPDFSearchViewportBox>[1];
  containerHeight: number;
  obscuredBlockEnd: number;
};

/** Centre the whole passage, or align its first line when it exceeds the visible area. */
export const getDocumentMarkScrollTop = ({
  pageTop,
  boxes,
  viewport,
  containerHeight,
  obscuredBlockEnd,
}: DocumentMarkScrollOptions) => {
  let top = Infinity;
  let bottom = -Infinity;
  for (const box of boxes) {
    const rect = toPDFSearchViewportBox(box, viewport);
    if (rect && rect.width > 0 && rect.height > 0) {
      top = Math.min(top, rect.top);
      bottom = Math.max(bottom, rect.top + rect.height);
    }
  }
  if (bottom <= top) {
    return pageTop;
  }
  return getCenteredSearchMatchScrollTop({
    containerHeight,
    containerTop: 0,
    currentScrollTop: pageTop,
    matchHeight: bottom - top,
    matchTop: top,
    obscuredBlockEnd,
  });
};

type GetPDFPageScrollTopArgs = {
  currentScrollTop: number;
  pageTop: number;
  viewportTop: number;
};

export const getPDFPageScrollTop = ({
  currentScrollTop,
  pageTop,
  viewportTop,
}: GetPDFPageScrollTopArgs) => currentScrollTop + pageTop - viewportTop;

type IsPDFSearchMatchScrollRequestArgs = {
  matchIndex: number;
  pageId: string;
  scrollTo: PDFScrollTo | null;
};

export const isPDFSearchMatchScrollRequest = ({
  matchIndex,
  pageId,
  scrollTo,
}: IsPDFSearchMatchScrollRequestArgs): boolean =>
  scrollTo?.pageId === pageId &&
  scrollTo.target?.kind === "searchMatch" &&
  scrollTo.target.matchIndex === matchIndex;
