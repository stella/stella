/**
 * An answer's prose reads at the reading column's measure; its wide blocks
 * (tables, a Mermaid diagram, a code block) at the top of the answer hug their
 * content between the column's width and 64rem, centred on the column and
 * inside the pane. A block nested in the text stays in the column, and a pane
 * too narrow for the column leaves no room to widen into.
 *
 * The bench at `/dev?visual=chat-wide-blocks` renders two settled turns in
 * the chat page's own transcript boxes, the pane as wide as the page. The
 * second answer is in Arabic; the right-to-left project mirrors the thread.
 */

import type { Locator, Page } from "@playwright/test";

import {
  expect,
  expectGeometry,
  stableBoundingBox,
  test,
} from "../helpers/stable-geometry";

// Subpixel layout can split a centred box by a fraction of a pixel.
const EPSILON_PX = 1;
// `max-w-5xl`, the wide measure in `chat-reading-column.ts`.
const WIDE_MEASURE_PX = 1024;
// The column's own gutter (`px-4`), which a wide block keeps from the pane.
const PANE_GUTTER_PX = 16;

type Edges = { start: number; end: number };

const edgesOf = async (page: Page, locator: Locator): Promise<Edges> => {
  const box = await stableBoundingBox(page, locator);
  return { start: box.x, end: box.x + box.width };
};

const openBench = async (page: Page) => {
  await page.goto("/dev?visual=chat-wide-blocks", {
    waitUntil: "domcontentloaded",
  });
  await expect(page.locator("[data-diagram-state=rendered]")).toBeVisible();
  const column = page.locator("[data-chat-wide-blocks-column]");
  const box = await stableBoundingBox(page, column);
  const padding = await column.evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      start: Number.parseFloat(style.paddingLeft),
      end: Number.parseFloat(style.paddingRight),
    };
  });
  const answers = page.locator(".is-assistant");
  return {
    // The text's edges: the column's box inside its gutters.
    column: {
      start: box.x + padding.start,
      end: box.x + box.width - padding.end,
    },
    pane: await edgesOf(page, page.locator("[role=log]")),
    czech: answers.first(),
    arabic: answers.last(),
  };
};

const topBlocks = (answer: Locator) =>
  answer.locator("[data-answer-wide-block] > *");

const expectSameEdges = (actual: Edges, expected: Edges) => {
  expectGeometry(actual.start, expected.start, EPSILON_PX);
  expectGeometry(actual.end, expected.end, EPSILON_PX);
};

const expectCentredBreakout = (block: Edges, column: Edges, pane: Edges) => {
  const width = block.end - block.start;
  expect(width).toBeGreaterThan(column.end - column.start + EPSILON_PX);
  expect(width).toBeLessThanOrEqual(WIDE_MEASURE_PX + EPSILON_PX);
  expectGeometry(
    (block.start + block.end) / 2,
    (column.start + column.end) / 2,
    EPSILON_PX,
  );
  expect(block.start).toBeGreaterThanOrEqual(
    pane.start + PANE_GUTTER_PX - EPSILON_PX,
  );
  expect(block.end).toBeLessThanOrEqual(pane.end - PANE_GUTTER_PX + EPSILON_PX);
};

test.describe("a pane with room beside the column", () => {
  test.use({ viewport: { width: 1600, height: 1000 } });

  test("wide answer blocks grow into the pane, centred on the reading column", async ({
    page,
  }) => {
    const { column, pane, czech, arabic } = await openBench(page);

    expectSameEdges(await edgesOf(page, czech.locator("p").first()), column);

    const tables = topBlocks(czech).and(
      czech.locator("[data-slot=answer-table]"),
    );
    // The first table's cells run wider than the column; the second's fit it.
    expectCentredBreakout(await edgesOf(page, tables.nth(0)), column, pane);
    expectSameEdges(await edgesOf(page, tables.nth(1)), column);

    for (const selector of [
      "[data-diagram-state=rendered]",
      "[data-streamdown=code-block]",
    ]) {
      expectCentredBreakout(
        await edgesOf(page, topBlocks(czech).and(czech.locator(selector))),
        column,
        pane,
      );
    }

    // A table inside a numbered step belongs to that text.
    const nested = czech.locator("li [data-slot=answer-table]");
    await expect(nested).toHaveCount(1);
    const nestedEdges = await edgesOf(page, nested);
    expect(nestedEdges.start).toBeGreaterThanOrEqual(column.start - EPSILON_PX);
    expect(nestedEdges.end).toBeLessThanOrEqual(column.end + EPSILON_PX);

    // In the right-to-left project the frames lay out right to left, so the
    // same centring is checked mirrored.
    const arabicWide = topBlocks(arabic).first();
    const direction = await arabicWide.evaluate(
      (element) => getComputedStyle(element.parentElement ?? element).direction,
    );
    expect(direction).toBe(
      test.info().project.name.endsWith("-rtl") ? "rtl" : "ltr",
    );
    expectCentredBreakout(await edgesOf(page, arabicWide), column, pane);
  });

  test("a table shown as its chart reads at the column's width", async ({
    page,
  }) => {
    const { column, czech } = await openBench(page);
    const chartable = czech.locator(
      '[data-slot=answer-table]:has([id$="-chart"])',
    );
    await chartable.hover();
    await chartable.locator('[id$="-chart"]').click();
    await expect(chartable.locator('[data-slot="table-chart"]')).toBeVisible();
    expectSameEdges(await edgesOf(page, chartable), column);
  });
});

test.describe("a pane narrower than the column", () => {
  test.use({ viewport: { width: 700, height: 1000 } });

  test("leaves every block in the column", async ({ page }) => {
    const { column, czech, arabic } = await openBench(page);
    for (const answer of [czech, arabic]) {
      const blocks = topBlocks(answer);
      const count = await blocks.count();
      expect(count).toBeGreaterThan(0);
      for (let index = 0; index < count; index += 1) {
        expectSameEdges(await edgesOf(page, blocks.nth(index)), column);
      }
    }
  });
});
