import type { CSSProperties } from "react";

import {
  DOCX_PAGE_TOP_SPACE,
  DOCX_PAGE_WIDTH,
  DOCX_PENDING_PAGE_ASPECT_RATIO,
  docxPageWidthCss,
} from "@/components/docx/docx-page.logic";

/**
 * The scroll surface the sheet's page sits in, as the editor's viewport is:
 * the page centred with no side padding (the fit leaves the room beside it)
 * and no taller than a page is.
 */
const DOCX_LOADING_SURFACE_CLASS =
  "folio-docx-preview flex min-h-0 flex-1 items-start justify-center overflow-auto";

/** The placeholder page, sized by its caller. */
const DocxLoadingPage = ({ style }: { style: CSSProperties }) => (
  <div
    className="shrink-0"
    style={{
      backgroundColor: "var(--document-preview-page, var(--doc-page))",
      ...style,
    }}
  >
    <div className="mx-auto mt-[17%] flex w-[68%] flex-col gap-3">
      <div className="bg-muted-foreground/18 h-4 w-2/5 rounded-sm" />
      <div className="bg-muted-foreground/14 h-3 w-full rounded-sm" />
      <div className="bg-muted-foreground/14 h-3 w-11/12 rounded-sm" />
      <div className="bg-muted-foreground/14 h-3 w-10/12 rounded-sm" />
      <div className="mt-5 space-y-2">
        <div className="bg-muted-foreground/10 h-3 w-full rounded-sm" />
        <div className="bg-muted-foreground/10 h-3 w-[94%] rounded-sm" />
        <div className="bg-muted-foreground/10 h-3 w-[88%] rounded-sm" />
      </div>
    </div>
  </div>
);

type DocxLoadingSheetProps = {
  /** The reader's zoom nudge, added to the fit. */
  scaleOffset?: number | undefined;
  /** The page's zoom where the view already measured one; fitted otherwise. */
  zoom?: number | undefined;
};

/**
 * What stands in for a document until it is drawn, in every view that shows
 * one. CSS fits the page to the width the editor's fit would give it, so the
 * sheet is the right size in its first frame, which a measurement only is in
 * its second, and the document that replaces it keeps the page's box.
 */
export const DocxLoadingSheet = ({
  scaleOffset = 0,
  zoom,
}: DocxLoadingSheetProps) => {
  const width =
    zoom === undefined
      ? docxPageWidthCss(scaleOffset)
      : `${String(DOCX_PAGE_WIDTH * zoom)}px`;
  return (
    <div className="@container flex min-h-0 flex-1 flex-col">
      <div aria-hidden="true" className={DOCX_LOADING_SURFACE_CLASS}>
        <DocxLoadingPage
          style={{
            aspectRatio: DOCX_PENDING_PAGE_ASPECT_RATIO,
            // The room above the page zooms with it, as the editor's does.
            marginTop: `calc(${width} * ${String(DOCX_PAGE_TOP_SPACE / DOCX_PAGE_WIDTH)})`,
            width,
          }}
        />
      </div>
    </div>
  );
};
