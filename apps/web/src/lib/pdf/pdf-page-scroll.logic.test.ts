import { describe, expect, it } from "bun:test";

import {
  getDocumentMarkScrollTop,
  getPDFPageScrollTop,
  isPDFSearchMatchScrollRequest,
} from "@/lib/pdf/pdf-page-scroll.logic";

describe("PDF document mark navigation", () => {
  const pageTop = 3200;
  const containerHeight = 600;
  const boxes = [
    { x: 10, y: 20, width: 40, height: 10 },
    { x: 10, y: 90, width: 60, height: 10 },
  ];

  it("centres the complete passage above the composer at the active zoom", () => {
    for (const scale of [0.75, 1, 2]) {
      for (const obscuredBlockEnd of [0, 160]) {
        const scrollTop = getDocumentMarkScrollTop({
          pageTop,
          boxes,
          containerHeight,
          obscuredBlockEnd,
          viewport: {
            convertToViewportPoint: (x, y) => [x * scale, (1000 - y) * scale],
          },
        });
        const visibleHeight = containerHeight - obscuredBlockEnd;
        const top = pageTop + 900 * scale - scrollTop;
        const bottom = pageTop + 980 * scale - scrollTop;
        expect(top).toBeGreaterThan(0);
        expect(bottom).toBeLessThan(visibleHeight);
        expect(top).toBe(visibleHeight - bottom);
      }
    }
  });

  it("keeps the first line readable when the passage exceeds the uncovered height", () => {
    expect(
      getDocumentMarkScrollTop({
        pageTop,
        boxes,
        containerHeight: 200,
        obscuredBlockEnd: 160,
        viewport: { convertToViewportPoint: (x, y) => [x, 1000 - y] },
      }),
    ).toBe(pageTop + 900);
  });
});

describe("getPDFPageScrollTop", () => {
  it("aligns a page within its existing PDF viewport", () => {
    expect(
      getPDFPageScrollTop({
        currentScrollTop: 240,
        pageTop: 620,
        viewportTop: 120,
      }),
    ).toBe(740);
  });

  it("preserves the viewport offset when the page is above it", () => {
    expect(
      getPDFPageScrollTop({
        currentScrollTop: 900,
        pageTop: 80,
        viewportTop: 180,
      }),
    ).toBe(800);
  });
});

describe("PDF search match scroll requests", () => {
  it("matches only the requested result on the requested page", () => {
    const scrollTo = {
      pageId: "page-3",
      target: { kind: "searchMatch", matchIndex: 7 },
    } as const;

    expect(
      isPDFSearchMatchScrollRequest({
        matchIndex: 7,
        pageId: "page-3",
        scrollTo,
      }),
    ).toBe(true);
    expect(
      isPDFSearchMatchScrollRequest({
        matchIndex: 6,
        pageId: "page-3",
        scrollTo,
      }),
    ).toBe(false);
    expect(
      isPDFSearchMatchScrollRequest({
        matchIndex: 7,
        pageId: "page-2",
        scrollTo,
      }),
    ).toBe(false);
  });

  it("does not consume page alignment or other overlay requests", () => {
    expect(
      isPDFSearchMatchScrollRequest({
        matchIndex: 0,
        pageId: "page-1",
        scrollTo: { pageId: "page-1" },
      }),
    ).toBe(false);
    expect(
      isPDFSearchMatchScrollRequest({
        matchIndex: 0,
        pageId: "page-1",
        scrollTo: {
          pageId: "page-1",
          target: { kind: "justification", id: "justification-1" },
        },
      }),
    ).toBe(false);
  });
});
