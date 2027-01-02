import { expect, type Locator, type Page, test } from "@playwright/test";

const fixturePath = "/src/components/fixtures/switch-direction.fixture.html";

test.use({
  viewport: { width: 1280, height: 800 },
  isMobile: false,
  hasTouch: false,
  deviceScaleFactor: 1,
});

const DIRECTIONS = ["ltr", "rtl"] as const;
type Direction = (typeof DIRECTIONS)[number];

// The thumb rests at most this far from the track's edge (its inset).
const EDGE_INSET_PX = 2.5;

type Placement = {
  /** From the track's inline-start edge to the thumb's. */
  startGap: number;
  /** From the thumb's inline-end edge to the track's. */
  endGap: number;
  /** The thumb's transform origin, from its inline-start edge. */
  originFromStart: number;
  thumbWidth: number;
};

const placement = async (
  thumb: Locator,
  direction: Direction,
): Promise<Placement> =>
  await thumb.evaluate((element, dir) => {
    const track = element.parentElement;
    if (track === null) {
      throw new Error("The thumb has no track.");
    }
    const thumbRect = element.getBoundingClientRect();
    const trackRect = track.getBoundingClientRect();
    const style = getComputedStyle(element);
    const originX = Number.parseFloat(
      style.transformOrigin.split(" ")[0] ?? "",
    );
    // The layout width, before a press stretch scales it.
    const width = Number.parseFloat(style.width);
    return dir === "ltr"
      ? {
          startGap: thumbRect.left - trackRect.left,
          endGap: trackRect.right - thumbRect.right,
          originFromStart: originX,
          thumbWidth: width,
        }
      : {
          startGap: trackRect.right - thumbRect.right,
          endGap: thumbRect.left - trackRect.left,
          originFromStart: width - originX,
          thumbWidth: width,
        };
  }, direction);

const switchThumb = (page: Page, name: string) =>
  page
    .getByRole("switch", { name, exact: true })
    .locator('[data-slot="switch-thumb"]');

const menuThumb = (page: Page, name: string) =>
  page
    .getByRole("menuitemcheckbox", { name, exact: true })
    .locator('[data-slot="menu-switch-thumb"]');

const expectAtEdge = async (
  thumb: Locator,
  direction: Direction,
  edge: "start" | "end",
) => {
  await expect
    .poll(async () => {
      const { startGap, endGap } = await placement(thumb, direction);
      return edge === "end"
        ? endGap >= 0 && endGap <= EDGE_INSET_PX && startGap > endGap
        : startGap >= 0 && startGap <= EDGE_INSET_PX && endGap > startGap;
    })
    .toBe(true);
};

for (const direction of DIRECTIONS) {
  test.describe(`in ${direction}`, () => {
    test.beforeEach(async ({ page }) => {
      await page.goto(`${fixturePath}?dir=${direction}`);
      await expect(
        page.getByRole("menuitemcheckbox", { name: "Menu switch on" }),
      ).toBeVisible();
    });

    test("a switch's thumb sits at the inline end when on and the start when off", async ({
      page,
    }) => {
      await expectAtEdge(switchThumb(page, "Switch on"), direction, "end");
      await expectAtEdge(switchThumb(page, "Switch off"), direction, "start");
      await expectAtEdge(
        switchThumb(page, "Small switch on"),
        direction,
        "end",
      );
      await expectAtEdge(
        switchThumb(page, "Small switch off"),
        direction,
        "start",
      );
    });

    test("a menu switch item's thumb sits where the switch's does", async ({
      page,
    }) => {
      await expectAtEdge(menuThumb(page, "Menu switch on"), direction, "end");
      await expectAtEdge(
        menuThumb(page, "Menu switch off"),
        direction,
        "start",
      );
    });

    test("labels after an icon start at one line in every kind of menu row", async ({
      page,
    }) => {
      const labels = page.getByTestId("icon-row-label");
      await expect(labels).toHaveCount(3);
      await expect
        .poll(async () => {
          const starts = await labels.evaluateAll(
            (elements, dir) =>
              elements.map((element) => {
                const rect = element.getBoundingClientRect();
                return dir === "ltr" ? rect.left : rect.right;
              }),
            direction,
          );
          return Math.max(...starts) - Math.min(...starts);
        })
        .toBeLessThan(0.5);
    });

    test("a submenu row's arrow sits at the inline end", async ({ page }) => {
      await expect
        .poll(
          async () =>
            await page.getByTestId("submenu-row").evaluate((row, dir) => {
              const arrow = row.querySelector(":scope > svg:last-child");
              if (arrow === null) {
                throw new Error("The submenu row has no arrow.");
              }
              const rowRect = row.getBoundingClientRect();
              const arrowRect = arrow.getBoundingClientRect();
              return dir === "ltr"
                ? rowRect.right - arrowRect.right
                : arrowRect.left - rowRect.left;
            }, direction),
        )
        .toBeLessThanOrEqual(8);
    });

    test("a press stretches the menu switch thumb into the track", async ({
      page,
    }) => {
      // Off, the thumb grows from its inline-start edge; on, from its
      // inline-end edge. Either way it grows toward the middle of the track.
      await expect
        .poll(async () => {
          const { originFromStart } = await placement(
            menuThumb(page, "Menu switch off"),
            direction,
          );
          return originFromStart;
        })
        .toBe(0);
      await expect
        .poll(async () => {
          const { originFromStart, thumbWidth } = await placement(
            menuThumb(page, "Menu switch on"),
            direction,
          );
          return originFromStart === thumbWidth;
        })
        .toBe(true);
    });
  });
}
