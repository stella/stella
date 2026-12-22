import { expect, test } from "bun:test";

import { startPdfLayout, visiblePdfPage } from "./pdf-layout";
import type { PdfBatch } from "./pdf-layout";
import { anchoredScroll } from "./zoom";

const pageWidth = (page: number) => (page % 2 === 0 ? 612 : 792);
const pageHeight = (page: number) => (page % 2 === 0 ? 792 : 612);

const viewer = (
  pageCount: number,
  { invalidPage = -1 }: { invalidPage?: number } = {},
) => {
  const reads: number[] = [];
  const batches: PdfBatch[] = [];
  const pending = new Set<() => void>();
  const failures: unknown[] = [];
  let ready = 0;
  let freed = 0;
  let painted: (() => void) | undefined;
  const close = startPdfLayout({
    pdf: {
      pageCount,
      width: (index) => {
        reads.push(index);
        return index === invalidPage ? 0 : pageWidth(index);
      },
      height: pageHeight,
      free: () => {
        freed += 1;
      },
    },
    append: (batch, notify) => {
      batches.push(batch);
      painted = notify;
    },
    schedule: (next) => {
      pending.add(next);
      return () => {
        pending.delete(next);
      };
    },
    ready: () => {
      ready += 1;
    },
    failed: (error) => {
      failures.push(error);
    },
  });
  return {
    reads,
    batches,
    failures,
    pending,
    close,
    paint: () => painted?.(),
    ready: () => ready,
    freed: () => freed,
    tick: () => {
      const tasks = [...pending];
      pending.clear();
      for (const task of tasks) {
        task();
      }
    },
  };
};

test("only the opening page is measured until its canvas reports a successful draw", () => {
  const view = viewer(100_000);
  view.tick();
  expect(view.reads).toHaveLength(1);
  expect(view.reads).toEqual([0]);
  expect(view.ready()).toBe(0);
  expect(view.pending.size).toBe(0);
  view.paint();
  view.paint();
  expect(view.ready()).toBe(1);
  expect(view.reads).toEqual([0]);
  expect(view.pending.size).toBe(1);
  view.tick();
  expect(view.reads.length).toBeGreaterThan(1);
  expect(view.reads.length).toBeLessThanOrEqual(17);
  view.close();
});

test("appended pages retain exact search indices and sizes across changes of orientation", () => {
  for (const count of [1, 2, 16, 17, 18, 99, 500]) {
    const view = viewer(count);
    view.paint();
    for (let turn = 0; turn < count && view.pending.size > 0; turn += 1) {
      view.tick();
    }
    expect(view.pending.size).toBe(0);
    expect(view.failures).toEqual([]);
    const pages = Array.from({ length: count }, (_, index) => index);
    expect(view.reads).toEqual(pages);
    expect(
      view.batches.flatMap(({ start, pages: sizes }) =>
        sizes.map((size, offset) => ({ index: start + offset, ...size })),
      ),
    ).toEqual(
      pages.map((index) => ({
        index,
        width: pageWidth(index),
        height: pageHeight(index),
      })),
    );
    view.close();
    expect(view.freed()).toBe(1);
  }
});

test("leaving before or after first paint prevents even a queued measurement on freed data", () => {
  for (const painted of [false, true]) {
    const view = viewer(100);
    if (painted) {
      view.paint();
    }
    const queued = [...view.pending];
    view.close();
    expect(view.pending.size).toBe(0);
    view.paint();
    for (const task of queued) {
      task();
    }
    expect(view.freed()).toBe(1);
    expect(view.reads).toEqual([0]);
    expect(view.ready()).toBe(Number(painted));
    expect(view.pending.size).toBe(0);
  }
});

test("empty or invalid dimensions stop the layout and report one failure", () => {
  for (const view of [
    viewer(0),
    viewer(5, { invalidPage: 0 }),
    viewer(40, { invalidPage: 4 }),
  ]) {
    view.paint();
    view.tick();
    view.paint();
    expect(view.failures).toHaveLength(1);
    expect(view.pending.size).toBe(0);
    expect(view.batches.length).toBeLessThanOrEqual(1);
    view.close();
    expect(view.freed()).toBe(1);
  }
});

test("the position stays on the centred page through zoom on mixed page sizes", () => {
  const viewport = 560;
  const gap = 12;
  const before = [840, 240, 460, 800, 990, 400, 960];
  const pageTop = (heights: number[], index: number) =>
    heights.slice(0, index).reduce((sum, height) => sum + height + gap, gap);
  for (const zoom of [0.75, 1, 1.25, 1.5, 2]) {
    const after = before.map((height) => height * zoom);
    const extent = after.reduce((sum, height) => sum + height + gap, gap);
    for (const [index, height] of before.entries()) {
      const offset = anchoredScroll({
        offset: pageTop(before, index) + height / 2 - viewport / 2,
        lead: gap,
        gap,
        viewport,
        before,
        after,
      });
      expect(
        visiblePdfPage({
          count: after.length,
          top: (page) => pageTop(after, page),
          offset,
          viewport,
          extent,
        }),
      ).toBe(index + 1);
    }
  }
});

test("the counter includes short edge pages and looks up distant pages logarithmically", () => {
  let reads = 0;
  const page = (offset: number) =>
    visiblePdfPage({
      count: 100_000,
      viewport: 800,
      extent: 10_000_000,
      offset,
      top: (index) => {
        reads += 1;
        return index * 100;
      },
    });
  expect(page(-20)).toBe(1);
  expect(page(9_999_200)).toBe(100_000);
  expect(page(5_000_000)).toBe(50_005);
  expect(reads).toBeLessThan(20);
});
