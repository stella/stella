import { expect, type Locator, type Page, test } from "@playwright/test";

// WebKit is where a `field-sizing: content` field outgrew its wrapper: it
// grows the field for a long placeholder but not an inline flex box around
// it.
test.use({
  browserName: "webkit",
  viewport: { width: 800, height: 900 },
  isMobile: false,
  hasTouch: false,
  deviceScaleFactor: 1,
});

// Subpixel layout can put an edge a fraction past its container.
const EPSILON_PX = 1;

type Rect = { top: number; bottom: number; left: number; right: number };

const rect = async (locator: Locator): Promise<Rect> =>
  locator.evaluate((element) => {
    const { top, bottom, left, right } = element.getBoundingClientRect();
    return { top, bottom, left, right };
  });

const parts = async (page: Page, name: string) => {
  const field = page.getByRole("textbox", { name });
  const control = page.locator('[data-slot="textarea-control"]', {
    has: field,
  });
  return {
    field,
    control,
    count: control.locator('[data-slot="textarea-count"]'),
  };
};

const expectWithinBlock = (inner: Rect, outer: Rect) => {
  expect(inner.top).toBeGreaterThanOrEqual(outer.top - EPSILON_PX);
  expect(inner.bottom).toBeLessThanOrEqual(outer.bottom + EPSILON_PX);
};

const expectInside = (inner: Rect, outer: Rect) => {
  expectWithinBlock(inner, outer);
  expect(inner.left).toBeGreaterThanOrEqual(outer.left - EPSILON_PX);
  expect(inner.right).toBeLessThanOrEqual(outer.right + EPSILON_PX);
};

test.beforeEach(async ({ page }) => {
  await page.goto("/src/components/fixtures/textarea.fixture.html");
  await expect(page.getByRole("textbox", { name: "Styled" })).toBeVisible();
});

test("the border grows with a long placeholder", async ({ page }) => {
  const { field, control } = await parts(page, "Styled");
  const fieldRect = await rect(field);
  // The placeholder wraps, so the field is taller than one line.
  expect(fieldRect.bottom - fieldRect.top).toBeGreaterThan(60);
  expectInside(fieldRect, await rect(control));
});

test("an inline field's wrapper grows with a long placeholder", async ({
  page,
}) => {
  const { field, control } = await parts(page, "Inline");
  const fieldRect = await rect(field);
  expect(fieldRect.bottom - fieldRect.top).toBeGreaterThan(40);
  // Only the block extent: the inline field's negative margin keeps its
  // text in line with the text around it, past the wrapper's inline edges.
  expectWithinBlock(fieldRect, await rect(control));
});

test("the count sits inside the bottom end of the border", async ({ page }) => {
  const { field, control, count } = await parts(page, "Counted");
  const controlRect = await rect(control);
  const countRect = await rect(count);
  expectInside(await rect(field), controlRect);
  expectInside(countRect, controlRect);
  // `bottom-1.5 end-3` inside a 1px border.
  expect(controlRect.bottom - countRect.bottom).toBeCloseTo(7, 0);
  expect(controlRect.right - countRect.right).toBeCloseTo(13, 0);
  await expect(count).toHaveText("0/280");
});

test("maxRows caps the field and the border follows the cap", async ({
  page,
}) => {
  const { field, control, count } = await parts(page, "Capped");
  const metrics = await field.evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      height: element.getBoundingClientRect().height,
      lineHeight: Number.parseFloat(style.lineHeight),
      paddingTop: Number.parseFloat(style.paddingTop),
      paddingBottom: Number.parseFloat(style.paddingBottom),
      scrollHeight: element.scrollHeight,
    };
  });
  expect(metrics.height).toBeCloseTo(
    4 * metrics.lineHeight + metrics.paddingTop + metrics.paddingBottom,
    0,
  );
  // Twelve lines do not fit in four, so the field scrolls.
  expect(metrics.scrollHeight).toBeGreaterThan(metrics.height);
  const controlRect = await rect(control);
  // The wrapper is the field plus its 1px border on each side.
  expect(controlRect.bottom - controlRect.top).toBeCloseTo(
    metrics.height + 2,
    0,
  );
  expectInside(await rect(count), controlRect);
});
