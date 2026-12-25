import { panic } from "better-result";

import type { DisplayedPageBox, PDFScrollTo } from "@/lib/pdf/pdf-context";
import { toPDFSearchViewportBox } from "@/lib/pdf/pdf-search";
import { getCenteredSearchMatchScrollTop } from "@/lib/search-match-navigation";

type PageViewport = Parameters<typeof toPDFSearchViewportBox>[1] & {
  scale: number;
};

/** Where a place on the displayed page is drawn at the page's scale. */
export const displayedBoxRect = (
  { left, top, width, height }: DisplayedPageBox,
  scale: number,
): DisplayedPageBox => ({
  left: left * scale,
  top: top * scale,
  width: width * scale,
  height: height * scale,
});

/** The places a request asks to see; none when the page itself will do. */
const targetRects = (
  target: PDFScrollTo["target"],
  viewport: PageViewport,
): DisplayedPageBox[] => {
  switch (target?.kind) {
    case "displayedBox":
      return [displayedBoxRect(target.box, viewport.scale)];
    case "documentMark":
      return target.boxes
        .map((box) => toPDFSearchViewportBox(box, viewport))
        .filter((box) => box !== null);
    // These scroll to their own element once the page has drawn it.
    case "justification":
    case "anonymizeEntity":
    case "searchMatch":
    case undefined:
      return [];
    default:
      target satisfies never;
      return panic("Unhandled PDF scroll target");
  }
};

type TargetScrollOptions = {
  pageTop: number;
  target: PDFScrollTo["target"];
  /** Undefined until the page has loaded. */
  viewport: PageViewport | undefined;
  containerHeight: number;
  obscuredBlockEnd: number;
};

/** Centre the whole passage, or align its first line when it exceeds the visible area. */
export const getTargetScrollTop = ({
  pageTop,
  target,
  viewport,
  containerHeight,
  obscuredBlockEnd,
}: TargetScrollOptions) => {
  let top = Infinity;
  let bottom = -Infinity;
  const rects = viewport === undefined ? [] : targetRects(target, viewport);
  for (const rect of rects) {
    if (rect.width > 0 && rect.height > 0) {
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
