import { expect } from "@playwright/test";

import { setPhoneContent } from "../helpers/phone-layout";
import {
  measureSidewaysOverflowAt,
  overflows,
  PHONE_OVERFLOW_WIDTH_PX,
} from "../helpers/phone-overflow";
import { test } from "../helpers/storm-watch-fixture";

test.use({ storageState: { cookies: [], origins: [] } });

const RESET = "<style>body { margin: 0; }</style>";

test("a box that fits the iPhone but not a 360px phone is named", async ({
  page,
}) => {
  // safe-html: static fixture markup.
  await setPhoneContent(
    page,
    `${RESET}<main id="page"><div data-testid="wide-card" style="width: 370px; height: 20px"></div></main>`,
  );
  const atIphone = await measureSidewaysOverflowAt(page, 375);
  expect(overflows(atIphone)).toBe(false);
  expect(atIphone.widest).toBeNull();

  const overflow = await measureSidewaysOverflowAt(
    page,
    PHONE_OVERFLOW_WIDTH_PX,
  );
  expect(overflow.viewportWidth).toBe(PHONE_OVERFLOW_WIDTH_PX);
  expect(overflow.pageWidth).toBe(370);
  expect(overflows(overflow)).toBe(true);
  expect(overflow.widest).toEqual({
    element: '[data-testid="wide-card"]',
    right: 370,
    container: "main#page",
    breaksOutAt: '[data-testid="wide-card"]',
  });
});

test("wide content in its own scroller keeps the page within the screen", async ({
  page,
}) => {
  // safe-html: static fixture markup.
  await setPhoneContent(
    page,
    `${RESET}<div style="overflow-x: auto"><table style="width: 600px"><tr><td>wide</td></tr></table></div>`,
  );
  const overflow = await measureSidewaysOverflowAt(
    page,
    PHONE_OVERFLOW_WIDTH_PX,
  );
  expect(overflows(overflow)).toBe(false);
  expect(overflow.widest).toBeNull();
});

test("a flex row stretched by a child names the child and where it breaks out", async ({
  page,
}) => {
  // safe-html: static fixture markup.
  await setPhoneContent(
    page,
    `${RESET}<section id="toolbar"><div style="display: inline-flex"><span style="display: block; flex: none; width: 420px; height: 10px" aria-label="Filters"></span></div></section>`,
  );
  const overflow = await measureSidewaysOverflowAt(
    page,
    PHONE_OVERFLOW_WIDTH_PX,
  );
  expect(overflows(overflow)).toBe(true);
  expect(overflow.widest).toEqual({
    element: 'span "Filters" inside section#toolbar',
    right: 420,
    container: "section#toolbar",
    breaksOutAt: "div inside section#toolbar",
  });
});

test("an unbreakable word running past its box names that box", async ({
  page,
}) => {
  // safe-html: static fixture markup.
  await setPhoneContent(
    page,
    `${RESET}<p data-testid="citation" style="font: 16px monospace">${"x".repeat(60)}</p>`,
  );
  const overflow = await measureSidewaysOverflowAt(
    page,
    PHONE_OVERFLOW_WIDTH_PX,
  );
  expect(overflows(overflow)).toBe(true);
  expect(overflow.widest?.element).toBe('[data-testid="citation"]');
  expect(overflow.widest?.right).toBe(overflow.pageWidth);
});

test("a fixed sheet wider than the screen does not count as page overflow", async ({
  page,
}) => {
  // safe-html: static fixture markup.
  await setPhoneContent(
    page,
    `${RESET}<div style="position: fixed; left: 0; top: 0; width: 500px; height: 10px"><span style="display: block; width: 500px; height: 10px"></span></div>`,
  );
  const overflow = await measureSidewaysOverflowAt(
    page,
    PHONE_OVERFLOW_WIDTH_PX,
  );
  expect(overflow.widest).toBeNull();
});
