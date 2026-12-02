import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

const fixturePath = "/src/components/fixtures/orientation-gate.fixture.html";

/** Sub-pixel layout rounding, not a gate that sits off the middle. */
const GATE_TOLERANCE_PX = 2;

/** Sub-pixel layout rounding, not a control nudged off the row's line. */
const ROW_TOLERANCE_PX = 1;

/** The scrolling element of the view's body, below the toolbar. */
const VIEW_VIEWPORT =
  '[data-testid="view-scroll"] > [data-slot="scroll-area-viewport"]';

/** The scrolling element of the table's own sideways scroller. */
const TABLE_VIEWPORT =
  '[data-testid="table-scroll"] > [data-slot="scroll-area-viewport"]';

// A phone held upright: the viewport, a touch screen and the coarse pointer
// the gate needs before it shows.
test.use({
  viewport: { width: 390, height: 844 },
  isMobile: true,
  hasTouch: true,
});

const openFixture = async (page: Page) => {
  await page.goto(fixturePath);
  await expect
    .poll(
      async () =>
        await page.evaluate(
          () => document.documentElement.dataset["orientationGateReady"] ?? "",
        ),
    )
    .toBe("true");
  expect(
    await page.evaluate(
      () =>
        matchMedia("(pointer: coarse)").matches &&
        matchMedia("(orientation: portrait)").matches,
    ),
  ).toBe(true);
};

type Box = { top: number; bottom: number; left: number; right: number };

const boxOf = async (page: Page, selector: string): Promise<Box> =>
  await page.locator(selector).evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return {
      top: rect.top,
      bottom: rect.bottom,
      left: rect.left,
      right: rect.right,
    };
  });

test("centres the gate in the area below the toolbar", async ({ page }) => {
  await openFixture(page);

  const gate = page.locator('[data-slot="orientation-gate"]');
  await expect(gate).toBeVisible();
  await expect(page.getByTestId("table")).toBeHidden();

  // What the gate draws, from the glyph's top to the button's bottom, against
  // the scroll area it fills.
  const area = await boxOf(page, VIEW_VIEWPORT);
  const content = await gate.evaluate((element) => {
    const children = [...element.children].map((child) =>
      child.getBoundingClientRect(),
    );
    return {
      top: Math.min(...children.map((rect) => rect.top)),
      bottom: Math.max(...children.map((rect) => rect.bottom)),
      left: Math.min(...children.map((rect) => rect.left)),
      right: Math.max(...children.map((rect) => rect.right)),
    };
  });

  expect(area.bottom - area.top).toBeGreaterThan(600);
  expect(
    Math.abs((content.top + content.bottom) / 2 - (area.top + area.bottom) / 2),
  ).toBeLessThanOrEqual(GATE_TOLERANCE_PX);
  expect(
    Math.abs((content.left + content.right) / 2 - (area.left + area.right) / 2),
  ).toBeLessThanOrEqual(GATE_TOLERANCE_PX);
  // Filling the area, it never makes the area scroll.
  expect(
    await page
      .locator(VIEW_VIEWPORT)
      .evaluate((element) => element.scrollHeight <= element.clientHeight),
  ).toBe(true);
});

test("shows the table upright once the reader asks", async ({ page }) => {
  await openFixture(page);

  await page.getByRole("button", { name: "Show anyway" }).tap();

  await expect(page.getByTestId("table")).toBeVisible();
  await expect(page.locator('[data-slot="orientation-gate"]')).toHaveCount(0);
  // The table scrolls sideways inside its own box, never the page.
  const scroll = await boxOf(page, TABLE_VIEWPORT);
  expect(scroll.right).toBeLessThanOrEqual(390);
  expect(
    await page
      .locator(TABLE_VIEWPORT)
      .evaluate((element) => element.scrollWidth > element.clientWidth),
  ).toBe(true);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
});

/** Where focus is: inside the revealed content, and the name it reads. */
const focusInContent = async (page: Page) =>
  await page.evaluate(() => {
    const content = document.querySelector(
      '[data-slot="orientation-gate-content"]',
    );
    const active = document.activeElement;
    return {
      inside: content !== null && active !== null && content.contains(active),
      name: active?.textContent ?? "",
    };
  });

test("moves focus to the table it shows, not to the page", async ({ page }) => {
  await openFixture(page);

  const reveal = page.getByRole("button", { name: "Show anyway" });
  await reveal.focus();
  await page.keyboard.press("Enter");

  await expect(page.getByTestId("table")).toBeVisible();
  await expect
    .poll(async () => await focusInContent(page))
    .toEqual({
      inside: true,
      name: "Table",
    });

  // A tap gets the same: the pressed button is gone, focus is not on body.
  await openFixture(page);
  await page.getByRole("button", { name: "Show anyway" }).tap();
  await expect
    .poll(async () => await focusInContent(page))
    .toEqual({
      inside: true,
      name: "Table",
    });
});

test("draws no nameless control before the gate's words are there", async ({
  page,
}) => {
  await page.goto(`${fixturePath}?pending`);
  await expect
    .poll(
      async () =>
        await page.evaluate(
          () => document.documentElement.dataset["orientationGateReady"] ?? "",
        ),
    )
    .toBe("true");

  const gate = page.locator('[data-slot="orientation-gate"]');
  await expect(gate).toBeVisible();
  // The button's face holds the button's box, out of reach and out of the
  // accessibility tree.
  await expect(gate.getByRole("button")).toHaveCount(0);
  const face = gate.locator('[data-slot="button-face"]');
  await expect(face).toBeVisible();
  await expect(face).toHaveAttribute("aria-hidden", "true");
});

test("turns the phone in the hint", async ({ page }) => {
  await openFixture(page);

  const running = await page
    .locator('[data-slot="rotate-to-landscape-glyph"] svg')
    .evaluateAll((glyphs) =>
      glyphs.map(
        (glyph) =>
          glyph
            .getAnimations()
            .filter((animation) => animation.playState === "running").length,
      ),
    );
  expect(running).toEqual([1, 1]);
});

test.describe("under reduced motion", () => {
  test.use({ reducedMotion: "reduce" });

  test("draws the hint still, the phone upright", async ({ page }) => {
    await openFixture(page);

    const glyphs = await page
      .locator('[data-slot="rotate-to-landscape-glyph"] svg')
      .evaluateAll((elements) =>
        elements.map((element) => ({
          animations: element.getAnimations().length,
          transform: getComputedStyle(element).transform,
        })),
      );
    expect(glyphs).toEqual([
      { animations: 0, transform: "none" },
      { animations: 0, transform: "none" },
    ]);
  });
});

test("lines every control in the view row up on one centre", async ({
  page,
}) => {
  await openFixture(page);

  const centres = await page.getByTestId("view-chrome").evaluate((row) => {
    const middle = (rect: DOMRect) => (rect.top + rect.bottom) / 2;
    const glyphOf = (element: Element | null) => {
      const glyph = element?.querySelector("svg");
      if (!glyph) {
        throw new Error("A control without its glyph");
      }
      return middle(glyph.getBoundingClientRect());
    };
    const tab = row.querySelector('[role="tab"][aria-selected="true"]');
    if (!tab) {
      throw new Error("No active tab");
    }
    const label = document.createRange();
    label.selectNodeContents(tab);
    const groupBy = row.querySelector('[data-testid="group-by"] > *');
    if (!groupBy) {
      throw new Error("No group-by select");
    }
    return {
      tabLabel: middle(label.getBoundingClientRect()),
      viewActions: glyphOf(row.querySelector('[aria-label="View actions"]')),
      addView: glyphOf(row.querySelector('[aria-label="Add view"]')),
      find: glyphOf(row.querySelector('[aria-label="Find in table"]')),
      filter: glyphOf(row.querySelector('[aria-label="Add filter"]')),
      sort: glyphOf(row.querySelector('[aria-label="Sort"]')),
      columns: glyphOf(row.querySelector('[aria-label="Columns"]')),
      groupBy: middle(groupBy.getBoundingClientRect()),
    };
  });

  const reference = centres.find;
  for (const [control, centre] of Object.entries(centres)) {
    expect
      .soft(
        Math.abs(centre - reference),
        `${control} sits off the row's centre`,
      )
      .toBeLessThanOrEqual(ROW_TOLERANCE_PX);
  }
});

test("keeps the toolbar's overflow inside its own strip", async ({ page }) => {
  await openFixture(page);

  const toolbar = page.getByTestId("view-toolbar");
  const strip = await boxOf(page, '[data-testid="view-toolbar"]');
  expect(strip.right).toBeLessThanOrEqual(390);
  expect(
    await toolbar.evaluate(
      (element) => element.scrollWidth > element.clientWidth,
    ),
  ).toBe(true);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);

  // The edge with controls past it fades; the edge with none stays sharp.
  const fades = async () =>
    await toolbar.evaluate((element) => ({
      start: element.style.getPropertyValue("--scroll-fade-left"),
      end: element.style.getPropertyValue("--scroll-fade-right"),
    }));
  await expect
    .poll(fades)
    .toEqual({ start: "0px", end: expect.not.stringMatching(/^0px$/u) });
  await toolbar.evaluate((element) => {
    element.scrollLeft = element.scrollWidth;
  });
  await expect
    .poll(fades)
    .toEqual({ start: expect.not.stringMatching(/^0px$/u), end: "0px" });
});
