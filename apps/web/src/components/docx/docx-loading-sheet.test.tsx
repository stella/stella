import { renderToStaticMarkup } from "react-dom/server";

import { expect, test } from "bun:test";

import {
  FIT_TO_WIDTH_MAX_ZOOM,
  FIT_TO_WIDTH_PADDING_PX,
  fitWidthZoom,
} from "@stll/folio-core/paged-layout/fitWidthZoom";

import { DocxLoadingSheet } from "@/components/docx/docx-loading-sheet";
import {
  DOCX_EDITOR_FIT_PAGE_WIDTH_CSS,
  DOCX_PAGE_WIDTH,
} from "@/components/docx/docx-page.logic";

// The sheet stands in for the editor while it loads. Its width has to be in
// the markup: a width that waits for a measurement draws one frame at the
// page's own size, wider than the pane it loads in.
test("the loading sheet is fitted in its first markup", () => {
  expect(renderToStaticMarkup(<DocxLoadingSheet />)).toContain(
    `width:${DOCX_EDITOR_FIT_PAGE_WIDTH_CSS}`,
  );
});

test("a zoom nudge is added to the fit and held to the allowed range", () => {
  expect(
    renderToStaticMarkup(<DocxLoadingSheet scaleOffset={0.5} />),
  ).toContain(
    `width:clamp(204px, calc(${DOCX_EDITOR_FIT_PAGE_WIDTH_CSS} + 408px), 1632px)`,
  );
});

test("a zoom the view already measured is taken as it is", () => {
  expect(renderToStaticMarkup(<DocxLoadingSheet zoom={0.5} />)).toContain(
    "width:408px",
  );
});

test("the sheet's CSS width is Folio's fit-width rule", () => {
  expect(DOCX_EDITOR_FIT_PAGE_WIDTH_CSS).toBe(
    `min(${String(FIT_TO_WIDTH_MAX_ZOOM * DOCX_PAGE_WIDTH)}px, calc(100cqw - ${String(FIT_TO_WIDTH_PADDING_PX)}px))`,
  );
  // At every column width it lands within the editor's rounding of its zoom.
  for (const columnWidth of [320, 480, 672, 704, 832, 1136, 1600]) {
    const { zoom } = fitWidthZoom({
      clientWidth: columnWidth,
      offsetWidth: columnWidth,
      pageWidth: DOCX_PAGE_WIDTH,
      reservedEdge: 0,
    });
    const cssPageWidth = Math.min(
      FIT_TO_WIDTH_MAX_ZOOM * DOCX_PAGE_WIDTH,
      columnWidth - FIT_TO_WIDTH_PADDING_PX,
    );
    expect(
      Math.abs(cssPageWidth - DOCX_PAGE_WIDTH * (zoom ?? 0)),
    ).toBeLessThanOrEqual(DOCX_PAGE_WIDTH / 100);
  }
});
