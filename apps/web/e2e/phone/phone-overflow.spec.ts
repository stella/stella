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

test("an absolute box escapes a clip below its containing block", async ({
  page,
}) => {
  // safe-html: static fixture markup.
  await setPhoneContent(
    page,
    `${RESET}<div id="anchor" style="position: relative"><div style="overflow: hidden; height: 20px"><span data-testid="popover" style="position: absolute; left: 0; top: 0; width: 400px; height: 10px"></span></div></div>`,
  );
  const overflow = await measureSidewaysOverflowAt(
    page,
    PHONE_OVERFLOW_WIDTH_PX,
  );
  expect(overflows(overflow)).toBe(true);
  expect(overflow.widest?.element).toBe('[data-testid="popover"]');
  expect(overflow.widest?.right).toBe(400);
});

test("an individual transform holds an absolute box inside its clip", async ({
  page,
}) => {
  // safe-html: static fixture markup.
  await setPhoneContent(
    page,
    `${RESET}<div style="overflow: hidden; height: 20px"><div style="translate: 0px"><span style="position: absolute; left: 0; top: 0; width: 600px; height: 10px"></span></div></div><div data-testid="wide" style="width: 370px; height: 10px"></div>`,
  );
  const overflow = await measureSidewaysOverflowAt(
    page,
    PHONE_OVERFLOW_WIDTH_PX,
  );
  expect(overflows(overflow)).toBe(true);
  expect(overflow.widest?.element).toBe('[data-testid="wide"]');
  expect(overflow.widest?.right).toBe(370);
});

test("a box about to transform (will-change) holds an absolute box inside its clip", async ({
  page,
}) => {
  // safe-html: static fixture markup.
  await setPhoneContent(
    page,
    `${RESET}<div style="overflow: hidden; height: 20px"><div style="will-change: transform"><span style="position: absolute; left: 0; top: 0; width: 600px; height: 10px"></span></div></div><div data-testid="wide" style="width: 370px; height: 10px"></div>`,
  );
  const overflow = await measureSidewaysOverflowAt(
    page,
    PHONE_OVERFLOW_WIDTH_PX,
  );
  expect(overflows(overflow)).toBe(true);
  expect(overflow.widest?.element).toBe('[data-testid="wide"]');
  expect(overflow.widest?.right).toBe(370);
});

test("a fixed box inside a transformed wrapper does not widen the page", async ({
  page,
}) => {
  // safe-html: static fixture markup.
  await setPhoneContent(
    page,
    `${RESET}<div style="width: 360px; transform: translateX(0)"><div style="position: fixed; left: 0; top: 0; width: 500px; height: 10px"></div></div>`,
  );
  const overflow = await measureSidewaysOverflowAt(
    page,
    PHONE_OVERFLOW_WIDTH_PX,
  );
  expect(overflows(overflow)).toBe(false);
  expect(overflow.widest).toBeNull();
});

test("a page whose width never settles is refused, not measured", async ({
  page,
}) => {
  // safe-html: static fixture markup.
  await setPhoneContent(
    page,
    `${RESET}<div id="flip" style="height: 10px"></div><script>let frames = 0; const flip = () => { document.getElementById("flip").style.width = frames++ % 2 === 0 ? "350px" : "370px"; requestAnimationFrame(flip); }; requestAnimationFrame(flip);</script>`,
  );
  await expect(
    measureSidewaysOverflowAt(page, PHONE_OVERFLOW_WIDTH_PX),
  ).rejects.toThrow(/kept changing/u);
});

test("text running straight out of the body names the body", async ({
  page,
}) => {
  // safe-html: static fixture markup.
  await setPhoneContent(
    page,
    `${RESET}<style>body { font: 16px monospace; }</style>${"y".repeat(60)}`,
  );
  const overflow = await measureSidewaysOverflowAt(
    page,
    PHONE_OVERFLOW_WIDTH_PX,
  );
  expect(overflows(overflow)).toBe(true);
  expect(overflow.widest?.element).toMatch(/^body /u);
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
