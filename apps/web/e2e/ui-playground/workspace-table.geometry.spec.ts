/**
 * The workspace table's geometry.
 *
 * Four things about the shared table are true by layout or not at all, and none
 * of them survives a unit test: the table scrolls inside the height its host
 * gives it, the header freezes while the body scrolls under it, a pinned column
 * freezes at the same inline offset in the header as in every row, and a column
 * is one width in the header and in the body. They are measured here on the
 * bench at `/dev?visual=workspace-table`, which mounts the product's own
 * results table.
 *
 * Every project runs them, so the inline-axis assertions are made under `ar`
 * (RTL) as well: the comparisons are between two boxes of the same table, which
 * holds whichever edge the inline start is.
 */

import type { Page } from "@playwright/test";

import {
  expect,
  expectGeometry,
  stableBoundingBox,
  test,
  waitForStableGeometry,
} from "../helpers/stable-geometry";

const SECTION = '[data-playground-section="workspace-table"]';
const SCROLL_BOX = `${SECTION} [data-slot="workspace-table-scroll"]`;
const HEADER_CELL = `${SECTION} [data-slot="workspace-grid-head"]`;
const BODY_ROW = `${SECTION} [data-slot="workspace-grid-row"][data-index]`;
const TABLE_MEASUREMENTS = [
  SCROLL_BOX,
  HEADER_CELL,
  BODY_ROW,
  `${BODY_ROW} [data-slot="workspace-grid-cell"]`,
].join(", ");

/** The column pinned past the checkbox, so its offset is not zero. */
const PINNED_COLUMN_INDEX = 2;

/** How far a row's box may differ from its tallest cell before it is clipping. */
const BOX_TOLERANCE_PX = 1;

type CellBox = {
  inlineOffset: number;
  blockOffset: number;
  width: number;
  height: number;
};

type TableGeometry = {
  scroll: {
    scrollLeft: number;
    scrollTop: number;
    clientHeight: number;
    scrollHeight: number;
    clientWidth: number;
    scrollWidth: number;
  };
  renderedRowCount: number;
  headerCells: CellBox[];
  firstRowCells: CellBox[];
};

const readGeometry = async (page: Page) => {
  await waitForStableGeometry(page, page.locator(TABLE_MEASUREMENTS));
  return await page.evaluate(
    ([sectionSelector, scrollSelector]): TableGeometry => {
      const section = document.querySelector(sectionSelector);
      const scroll = section?.querySelector(scrollSelector);
      if (
        !(section instanceof HTMLElement) ||
        !(scroll instanceof HTMLElement)
      ) {
        throw new TypeError("workspace table bench is not mounted");
      }
      const origin = scroll.getBoundingClientRect();
      const box = (element: Element): CellBox => {
        const rect = element.getBoundingClientRect();
        return {
          inlineOffset: Math.round(rect.left - origin.left),
          blockOffset: Math.round(rect.top - origin.top),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        };
      };
      const rows = [
        ...section.querySelectorAll<HTMLElement>(
          '[data-slot="workspace-grid-row"][data-index]',
        ),
      ];
      // The first row the body draws: which one that is after a scroll
      // depends on how far below the window the table has mounted rows.
      const firstRow = rows
        .toSorted(
          (a, b) => Number(a.dataset["index"]) - Number(b.dataset["index"]),
        )
        .at(0);
      return {
        scroll: {
          scrollLeft: Math.round(scroll.scrollLeft),
          scrollTop: Math.round(scroll.scrollTop),
          clientHeight: scroll.clientHeight,
          scrollHeight: scroll.scrollHeight,
          clientWidth: scroll.clientWidth,
          scrollWidth: scroll.scrollWidth,
        },
        renderedRowCount: rows.length,
        headerCells: [
          ...section.querySelectorAll('[data-slot="workspace-grid-head"]'),
        ]
          .filter((cell) => cell.hasAttribute("aria-colindex"))
          .map(box),
        firstRowCells: firstRow
          ? [...firstRow.querySelectorAll('[data-slot="workspace-grid-cell"]')]
              .filter((cell) => cell.hasAttribute("aria-colindex"))
              .map(box)
          : [],
      };
    },
    [SECTION, '[data-slot="workspace-table-scroll"]'] as const,
  );
};

/**
 * Scroll the table's own box to the middle of an axis, or of both.
 */
const scrollToMiddle = async (
  page: Page,
  axes: { inline: boolean; block: boolean },
) => {
  await page.evaluate(
    ([scrollSelector, inline, block]) => {
      const scroll = document.querySelector(scrollSelector);
      if (!(scroll instanceof HTMLElement)) {
        throw new TypeError("workspace table scroll box is not mounted");
      }
      if (inline) {
        // `scrollLeft` is physical, and under `dir="rtl"` its scrollable range
        // runs from -(overflow) to 0, so the sign has to follow the direction
        // for the same call to move the table off its inline start in both.
        const overflow = (scroll.scrollWidth - scroll.clientWidth) / 2;
        scroll.scrollLeft =
          getComputedStyle(scroll).direction === "rtl" ? -overflow : overflow;
      }
      if (block) {
        scroll.scrollTop = (scroll.scrollHeight - scroll.clientHeight) / 2;
      }
    },
    [SCROLL_BOX, axes.inline, axes.block] as const,
  );
  await waitForStableGeometry(page, page.locator(TABLE_MEASUREMENTS));
};

test.beforeEach(async ({ page }) => {
  await page.goto("/dev?visual=workspace-table", {
    waitUntil: "domcontentloaded",
  });
  await page.locator(HEADER_CELL).first().waitFor();
  await page.locator(BODY_ROW).first().waitFor();
});

test("table measurements wait for a moving cell inside a fixed scroll box", async ({
  page,
}) => {
  const before = await readGeometry(page);
  const beforeCell = before.headerCells.at(0);
  if (beforeCell === undefined) {
    throw new Error("Table fixture has no measured header cell");
  }
  const cell = page.locator(`${HEADER_CELL}[aria-colindex]`).first();
  const displacement = 80;
  const animationId = "geometry-cell-motion";
  await cell.evaluate(
    (element, { distance, id }) => {
      const motion = element.animate(
        [
          { transform: "translateX(0px)" },
          { transform: `translateX(${distance}px)` },
        ],
        { duration: 1000, easing: "linear", fill: "forwards" },
      );
      motion.id = id;
    },
    { distance: displacement, id: animationId },
  );
  try {
    const after = await readGeometry(page);
    expect(
      await cell.evaluate(
        (element, id) =>
          element.getAnimations().find((motion) => motion.id === id)?.playState,
        animationId,
      ),
    ).toBe("finished");
    expect(after.scroll.clientWidth).toBe(before.scroll.clientWidth);
    expect(after.scroll.clientHeight).toBe(before.scroll.clientHeight);
    expect(after.headerCells.at(0)?.inlineOffset).toBe(
      beforeCell.inlineOffset + displacement,
    );
  } finally {
    await cell.evaluate((element, id) => {
      for (const motion of element.getAnimations()) {
        if (motion.id === id) {
          motion.cancel();
        }
      }
    }, animationId);
  }
});

test("the table scrolls inside the height its host gives it", async ({
  page,
}) => {
  const geometry = await readGeometry(page);

  // A table that grew to its rows has no scroll of its own: the header has
  // nothing to freeze against and the virtualizer windows nothing.
  expect(geometry.scroll.scrollHeight).toBeGreaterThan(
    geometry.scroll.clientHeight,
  );
  expect(geometry.scroll.scrollWidth).toBeGreaterThan(
    geometry.scroll.clientWidth,
  );
  expect(geometry.renderedRowCount).toBeLessThan(40);
});

test.describe("a short viewport", () => {
  test.use({ viewport: { width: 1440, height: 300 } });

  test("a viewport too short for the table keeps what is below it reachable", async ({
    page,
  }) => {
    // Short enough that the table's own minimum no longer fits beside the rest of
    // the stack. The bench's chrome is lighter than the results page's, so the
    // height at which that bites is lower here; the assertion below checks the
    // page really did overflow rather than trusting the number.
    const belowTable = page.locator(`${SECTION} > div:last-child`);
    const pageScrollerLocator = page
      .locator("main")
      .filter({ has: page.locator(SECTION) });
    await expect(belowTable).toBeVisible();

    const readReach = async () => {
      await waitForStableGeometry(page, [pageScrollerLocator, belowTable]);
      return await page.evaluate(
        ([sectionSelector]) => {
          const section = document.querySelector(sectionSelector);
          const pageScroller = section?.closest("main");
          const below = section?.lastElementChild;
          if (
            !(pageScroller instanceof HTMLElement) ||
            !(below instanceof HTMLElement)
          ) {
            throw new TypeError("workspace table bench is not mounted");
          }
          const scrollerBox = pageScroller.getBoundingClientRect();
          const belowBox = below.getBoundingClientRect();
          return {
            overflows:
              pageScroller.scrollHeight > pageScroller.clientHeight + 1,
            bottomWithinScroller: Math.round(
              scrollerBox.bottom - belowBox.bottom,
            ),
            height: Math.round(belowBox.height),
          };
        },
        [SECTION] as const,
      );
    };

    const before = await readReach();
    // The premise: the stack genuinely does not fit, so a fallback scroller is
    // the only thing that can bring what is under the table back into view.
    expect(before.overflows).toBe(true);
    expect(before.height).toBeGreaterThan(0);
    expect(before.bottomWithinScroller).toBeLessThan(0);

    // A wheel over the chrome above the table, not over the table's own scroll
    // box. `overflow: hidden` is still scriptable, so only a real gesture tells a
    // page that scrolls apart from one that merely clips.
    await page.mouse.move(720, 24);
    await page.mouse.wheel(0, 2000);
    await expect
      .poll(async () => (await readReach()).bottomWithinScroller)
      .toBeGreaterThanOrEqual(0);
  });
});

test("the header stays frozen while the body scrolls under it", async ({
  page,
}) => {
  await scrollToMiddle(page, { inline: false, block: true });
  const geometry = await readGeometry(page);

  expect(geometry.scroll.scrollTop).toBeGreaterThan(0);
  const headerCell = geometry.headerCells.at(0);
  const bodyCell = geometry.firstRowCells.at(0);
  expect(headerCell).toBeDefined();
  expect(bodyCell).toBeDefined();
  expect(headerCell?.blockOffset).toBe(0);
  // The body really did move; otherwise a header at 0 proves nothing.
  expect(bodyCell?.blockOffset).toBeLessThan(0);
});

test("a pinned column freezes at one inline offset in the header and the body", async ({
  page,
}) => {
  const atRest = await readGeometry(page);
  await scrollToMiddle(page, { inline: true, block: false });
  const scrolledInline = await readGeometry(page);
  expect(Math.abs(scrolledInline.scroll.scrollLeft)).toBeGreaterThan(0);

  const pinnedHeader = scrolledInline.headerCells.at(PINNED_COLUMN_INDEX - 1);
  const pinnedBody = scrolledInline.firstRowCells.at(PINNED_COLUMN_INDEX - 1);
  expect(pinnedHeader).toBeDefined();
  expect(pinnedBody).toBeDefined();
  expect(pinnedHeader?.inlineOffset).toBe(pinnedBody?.inlineOffset);
  // The pinned column did not move while the first unpinned one did, so the
  // equality above is a frozen column rather than a table that never scrolled.
  expect(pinnedHeader?.inlineOffset).toBe(
    atRest.headerCells.at(PINNED_COLUMN_INDEX - 1)?.inlineOffset,
  );
  const unpinnedTravel = Math.abs(
    (scrolledInline.headerCells.at(PINNED_COLUMN_INDEX)?.inlineOffset ?? 0) -
      (atRest.headerCells.at(PINNED_COLUMN_INDEX)?.inlineOffset ?? 0),
  );
  expect(unpinnedTravel).toBe(Math.abs(scrolledInline.scroll.scrollLeft));

  await scrollToMiddle(page, { inline: false, block: true });
  const scrolledBoth = await readGeometry(page);
  expect(scrolledBoth.scroll.scrollTop).toBeGreaterThan(0);
  expect(
    scrolledBoth.headerCells.at(PINNED_COLUMN_INDEX - 1)?.inlineOffset,
  ).toBe(scrolledBoth.firstRowCells.at(PINNED_COLUMN_INDEX - 1)?.inlineOffset);
  expect(
    scrolledBoth.headerCells.at(PINNED_COLUMN_INDEX - 1)?.blockOffset,
  ).toBe(0);
});

test("a column is one width in the header and in the body", async ({
  page,
}) => {
  await scrollToMiddle(page, { inline: true, block: true });
  const geometry = await readGeometry(page);

  expect(geometry.headerCells.length).toBeGreaterThan(4);
  expect(geometry.firstRowCells.length).toBe(geometry.headerCells.length);
  expect(geometry.firstRowCells.map((cell) => cell.width)).toEqual(
    geometry.headerCells.map((cell) => cell.width),
  );
  expect(geometry.firstRowCells.map((cell) => cell.inlineOffset)).toEqual(
    geometry.headerCells.map((cell) => cell.inlineOffset),
  );
});

test("a row shown whole is as tall as what it holds", async ({ page }) => {
  await page.locator('[data-playground-content-mode="fit-content"]').click();
  await waitForStableGeometry(page, page.locator(BODY_ROW).first());

  // Rows regrow and the virtualizer re-measures them, so the whole verdict is
  // polled rather than read once after a separate wait: reading the row's box
  // and its cells in two steps can catch a row mid-reflow.
  await expect
    .poll(async () =>
      page.evaluate(
        ([bodyRowSelector, tolerance]) => {
          const row = document.querySelector(
            `${bodyRowSelector}[data-index="0"]`,
          );
          if (!(row instanceof HTMLElement)) {
            return "row not mounted";
          }
          const cells = [
            ...row.querySelectorAll<HTMLElement>(
              '[data-slot="workspace-grid-cell"]',
            ),
          ];
          const rowHeight = Math.round(row.getBoundingClientRect().height);
          const tallestContent = Math.max(
            ...cells.map((cell) => cell.scrollHeight),
          );
          const overflowing = cells
            .filter((cell) => cell.scrollHeight > cell.clientHeight + tolerance)
            .map((cell) => cell.dataset["slot"] ?? "cell");
          if (rowHeight <= 48) {
            return `row still clamped at ${rowHeight}px`;
          }
          if (overflowing.length > 0) {
            return `${overflowing.length} cell(s) clipped`;
          }
          if (Math.abs(rowHeight - tallestContent) > tolerance) {
            return `row ${rowHeight}px vs content ${tallestContent}px`;
          }
          return "row is as tall as what it holds";
        },
        [BODY_ROW, BOX_TOLERANCE_PX] as const,
      ),
    )
    .toBe("row is as tall as what it holds");
});

/**
 * How far each value cell's first text line sits below the row number, per
 * rendered row. Text centres, not boxes: what must line up is what the reader
 * sees, whatever padding each cell's content carries above its text.
 */
const readFirstLineOffsets = async (page: Page) => {
  await waitForStableGeometry(page, page.locator(BODY_ROW));
  return await page.evaluate(
    ([bodyRowSelector]) => {
      const lineCentre = (node: Node) => {
        const range = document.createRange();
        range.selectNodeContents(node);
        const rect = range.getClientRects()[0];
        if (!rect) {
          throw new Error("text node has no line box");
        }
        return rect.top + rect.height / 2;
      };
      const firstText = (root: Element) => {
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
          acceptNode: (node) =>
            node.textContent?.trim() &&
            !node.parentElement?.closest('[aria-hidden="true"], .sr-only')
              ? NodeFilter.FILTER_ACCEPT
              : NodeFilter.FILTER_REJECT,
        });
        return walker.nextNode();
      };
      return [...document.querySelectorAll(bodyRowSelector)].map((row) => {
        const number = row.querySelector(
          '[data-slot="checkbox-cell-label"], [data-slot="table-row-number"]',
        );
        const numberText = number?.firstChild;
        if (!numberText) {
          throw new Error("row has no number");
        }
        const numberCentre = lineCentre(numberText);
        return [
          ...row.querySelectorAll(
            '[data-slot="workspace-grid-cell"][aria-colindex]',
          ),
        ]
          .filter((cell) => !cell.contains(number))
          .flatMap((cell) => {
            const text = firstText(cell);
            return text ? [lineCentre(text) - numberCentre] : [];
          });
      });
    },
    [BODY_ROW] as const,
  );
};

for (const contentMode of ["tight", "fit-content"] as const) {
  test(`the row number sits on its row's first text line (${contentMode})`, async ({
    page,
  }) => {
    await page
      .locator(`[data-playground-content-mode="${contentMode}"]`)
      .click();
    await expect
      .poll(async () => {
        const rows = await readFirstLineOffsets(page);
        const cellCount = rows.reduce((sum, row) => sum + row.length, 0);
        const worst = Math.max(...rows.flat().map(Math.abs));
        // The premise: rows and cells with text were measured at all.
        if (rows.length === 0 || cellCount < rows.length) {
          return `measured ${rows.length} rows, ${cellCount} cells`;
        }
        return worst <= BOX_TOLERANCE_PX
          ? "every first line within tolerance"
          : `a first line ${worst.toFixed(1)}px off the number`;
      })
      .toBe("every first line within tolerance");
  });
}

test("the whole selection cell toggles without opening a result and supports Shift and Space", async ({
  page,
}) => {
  const rows = page.locator(BODY_ROW);
  // The checkbox is named "Select <case number>" in the reader's language, so
  // a row is found by its case number alone, which every project, `ar`
  // included, puts in the name.
  const first = rows.filter({
    has: page.getByRole("checkbox", { name: "21 Cdo 1400/2024" }),
  });
  const firstSelection = first.locator('[data-slot="table-selection-cell"]');
  await expect(firstSelection).toHaveAttribute("aria-checked", "false");

  // The corner is outside the centred checkbox indicator.
  await firstSelection.click({ position: { x: 3, y: 3 } });
  await expect(first).toHaveAttribute("aria-selected", "true");
  await expect(first).not.toHaveAttribute("data-active", "true");

  const third = rows.filter({
    has: page.getByRole("checkbox", { name: "23 Cdo 1414/2024" }),
  });
  await third.locator('[data-slot="table-selection-cell"]').click({
    position: { x: 3, y: 3 },
    modifiers: ["Shift"],
  });
  await expect(page.locator(`${BODY_ROW}[aria-selected="true"]`)).toHaveCount(
    3,
  );
  await expect(page.locator(`${BODY_ROW}[data-active="true"]`)).toHaveCount(0);

  await firstSelection.focus();
  await firstSelection.press("Space");
  await expect(firstSelection).toHaveAttribute("aria-checked", "false");
  await expect(page.locator(`${BODY_ROW}[data-active="true"]`)).toHaveCount(0);
  await firstSelection.press("Space");
  await expect(firstSelection).toHaveAttribute("aria-checked", "true");
  await expect(firstSelection).toHaveCSS("cursor", "pointer");
});

test("selection floats above the footer without moving rows or resizing the table", async ({
  page,
}) => {
  const section = page.locator(SECTION);
  const scroll = page.locator(SCROLL_BOX);
  const first = page.locator(BODY_ROW).first();
  const bar = section.locator('[data-slot="floating-selection-bar"]');
  const footer = section.getByText("bench rows, fixed");
  const frame = await stableBoundingBox(page, section);
  const bounds = await stableBoundingBox(page, scroll);
  const row = await stableBoundingBox(page, first);
  const checkLayout = async () => {
    expect(await stableBoundingBox(page, scroll)).toEqual(bounds);
    expect(await stableBoundingBox(page, first)).toEqual(row);
  };

  await expect(bar).toHaveCount(0);
  await first.getByRole("checkbox").click();
  const checkBar = async () => {
    const box = await stableBoundingBox(page, bar);
    expectGeometry(
      box.x + box.width / 2,
      frame.x + frame.width / 2,
      BOX_TOLERANCE_PX,
    );
    expect(box.width).toBeLessThanOrEqual(frame.width);
    expect(box.y + box.height).toBeLessThan(
      (await stableBoundingBox(page, footer)).y,
    );
    await checkLayout();
  };
  await checkBar();
  const second = page.locator(BODY_ROW).nth(1);
  await expect(second).not.toHaveAttribute("aria-selected", "true");
  await bar.getByRole("button", { name: "Select all" }).click();
  await expect(second).toHaveAttribute("aria-selected", "true");
  await checkBar();
  await bar.getByRole("button").first().click();
  await expect(bar).toHaveCount(0);
  await checkLayout();
});
