import { expect, type Page, test } from "@playwright/test";

import { TOUCH_TARGET_REACH_PX } from "../lib/touch-target";

const fixturePath = "/src/components/fixtures/phone-fields.fixture.html";

// Subpixel layout can put a centre a fraction off.
const CENTRE_TOLERANCE_PX = 1;

type Box = { top: number; bottom: number; left: number; right: number };

const openFixture = async (page: Page) => {
  await page.goto(fixturePath, { waitUntil: "domcontentloaded" });
  await expect(page.getByTestId("toolbar-create")).toBeVisible();
};

/** The box of the element `testId` names and of its closest `ancestor`. */
const boxes = async (page: Page, testId: string, ancestor: string) =>
  await page.getByTestId(testId).evaluate((element, selector) => {
    const box = (node: Element): Box => {
      const rect = node.getBoundingClientRect();
      return {
        top: rect.top,
        bottom: rect.bottom,
        left: rect.left,
        right: rect.right,
      };
    };
    const outer = element.closest(selector);
    if (outer === null) {
      throw new TypeError(`${selector} is missing around the field`);
    }
    return { element: box(element), outer: box(outer) };
  }, ancestor);

const middle = (box: Box) => (box.top + box.bottom) / 2;
const height = (box: Box) => box.bottom - box.top;

test.describe("on a coarse pointer at a phone's width", () => {
  test.use({
    hasTouch: true,
    isMobile: true,
    viewport: { width: 390, height: 844 },
  });

  test("a picker's text and glyph sit in the middle of its 44px field", async ({
    page,
  }) => {
    await openFixture(page);
    expect(
      await page.evaluate(() => matchMedia("(pointer: coarse)").matches),
    ).toBe(true);

    const field = await boxes(
      page,
      "matter-combobox",
      '[data-slot="input-control"]',
    );
    // The control keeps a finger's height and the text box fills it, so the
    // placeholder, centred in its own box, is centred in the field.
    expect(height(field.outer)).toBeGreaterThanOrEqual(44);
    expect(
      Math.abs(middle(field.element) - middle(field.outer)),
    ).toBeLessThanOrEqual(CENTRE_TOLERANCE_PX);
    // Inside the border, the text box takes the field's whole height: a tap
    // anywhere on the field lands on the input.
    expect(height(field.outer) - height(field.element)).toBeLessThanOrEqual(2);

    const glyph = await page
      .locator('[data-slot="combobox-start-addon"] svg')
      .boundingBox();
    expect(glyph).not.toBeNull();
    if (glyph !== null) {
      expect(
        Math.abs(glyph.y + glyph.height / 2 - middle(field.outer)),
      ).toBeLessThanOrEqual(CENTRE_TOLERANCE_PX);
    }

    // The page's own search field, the same height, centred the same way.
    const search = await boxes(
      page,
      "page-search",
      '[data-slot="input-group"]',
    );
    expect(height(search.outer)).toBeGreaterThanOrEqual(44);
    expect(
      Math.abs(middle(search.element) - middle(search.outer)),
    ).toBeLessThanOrEqual(CENTRE_TOLERANCE_PX);

    // Its loading face is as tall, so the page stays when the field arrives.
    const face = await page.getByTestId("page-search-face").boundingBox();
    expect(face?.height).toBe(height(search.outer));

    // A bare field whose caller sized its wrapper: the text box fills it.
    const bare = await page.getByTestId("unstyled-input").evaluate((input) => {
      const wrapper = input.parentElement;
      if (wrapper === null) {
        throw new TypeError("the bare field has no wrapper");
      }
      return {
        input: input.getBoundingClientRect().height,
        inner: wrapper.clientHeight,
      };
    });
    expect(bare.inner).toBe(42);
    expect(bare.input).toBe(bare.inner);
  });

  test("an empty composer stays one line, and grows with what is typed", async ({
    page,
  }) => {
    await openFixture(page);
    const long = page.getByTestId("long-prompt");
    const line = (await page.getByTestId("short-prompt").boundingBox())?.height;
    expect(line).toBeGreaterThan(0);
    expect((await long.boundingBox())?.height).toBe(line);
    await long.fill(
      "What is typed wraps onto as many lines as it needs in this box",
    );
    expect((await long.boundingBox())?.height).toBeGreaterThan(line ?? 0);
  });

  test("a toolbar's search keeps the row's control height and its gutters", async ({
    page,
  }) => {
    await openFixture(page);

    const search = await boxes(
      page,
      "toolbar-search",
      '[data-testid="list-toolbar"]',
    );
    const fieldBox = await page
      .getByTestId("toolbar-search")
      .evaluate((element) => {
        const group = element.closest('[data-slot="input-group"]');
        if (group === null) {
          throw new TypeError("the toolbar search has no group");
        }
        const rect = group.getBoundingClientRect();
        return {
          top: rect.top,
          bottom: rect.bottom,
          left: rect.left,
          right: rect.right,
        };
      });
    const row = search.outer;
    // The field is drawn at the height of the row's buttons and stands clear
    // of the row's borders.
    const button = await page.getByTestId("toolbar-button").boundingBox();
    expect(button).not.toBeNull();
    if (button !== null) {
      expect(Math.abs(height(fieldBox) - button.height)).toBeLessThanOrEqual(
        0.5,
      );
    }
    expect(fieldBox.top - row.top).toBeGreaterThanOrEqual(4);
    expect(row.bottom - fieldBox.bottom).toBeGreaterThanOrEqual(4);
    expect(Math.abs(middle(fieldBox) - middle(row))).toBeLessThanOrEqual(
      CENTRE_TOLERANCE_PX,
    );
    expect(
      Math.abs(middle(search.element) - middle(fieldBox)),
    ).toBeLessThanOrEqual(CENTRE_TOLERANCE_PX);

    // The row keeps its padding at both ends and never scrolls sideways.
    const create = await page.getByTestId("toolbar-create").boundingBox();
    expect(create).not.toBeNull();
    if (create !== null) {
      expect(row.right - (create.x + create.width)).toBeGreaterThanOrEqual(8);
    }
    expect(fieldBox.left - row.left).toBeGreaterThanOrEqual(8);
    const overflow = await page.evaluate(() => ({
      page:
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth,
      row: (() => {
        const toolbar = document.querySelector('[data-testid="list-toolbar"]');
        return toolbar === null
          ? -1
          : toolbar.scrollWidth - toolbar.clientWidth;
      })(),
    }));
    expect(overflow).toEqual({ page: 0, row: 0 });

    // A tap just above or just below the drawn field still reaches it: its
    // touch area takes the shared reach past the field's border, which counts
    // from the padding edge, so past a 1px border it is half the reach.
    const input = page.getByTestId("toolbar-search");
    const centreX = (fieldBox.left + fieldBox.right) / 2;
    const reach = TOUCH_TARGET_REACH_PX / 2 - 0.5;
    for (const y of [fieldBox.top - reach, fieldBox.bottom + reach]) {
      await input.blur();
      await expect(input).not.toBeFocused();
      await page.touchscreen.tap(centreX, y);
      await expect(input).toBeFocused();
    }

    // Filled, the field shows its clear action inside the same line: it
    // keeps the row's control height and its clear stays reachable.
    await input.fill("lease");
    const clear = page.getByRole("button", { name: "Clear filter" });
    await expect(clear).toBeVisible();
    const filled = await page
      .getByTestId("toolbar-search")
      .evaluate((element) => {
        const group = element.closest('[data-slot="input-group"]');
        if (group === null) {
          throw new TypeError("the toolbar search has no group");
        }
        const rect = group.getBoundingClientRect();
        return {
          top: rect.top,
          bottom: rect.bottom,
          left: rect.left,
          right: rect.right,
        };
      });
    expect(Math.abs(height(filled) - height(fieldBox))).toBeLessThanOrEqual(
      0.5,
    );
    const clearBox = await clear.boundingBox();
    expect(clearBox).not.toBeNull();
    if (clearBox !== null) {
      expect(clearBox.y).toBeGreaterThanOrEqual(filled.top);
      expect(clearBox.y + clearBox.height).toBeLessThanOrEqual(filled.bottom);
    }
    await clear.tap();
    await expect(input).toHaveValue("");
  });
});
