/**
 * Tables in the reader share the width by their content: a word stays whole,
 * a row of one cell covers the table, and a table wider than the column scrolls
 * in its own box, never the page.
 */

import type { Locator, Page } from "@playwright/test";

import {
  expect,
  test,
  waitForStableGeometry,
} from "../helpers/stable-geometry";

// Playwright hides every scroll bar by default.
test.use({ launchOptions: { ignoreDefaultArgs: ["--hide-scrollbars"] } });

const openTables = async (page: Page) => {
  await page.goto("/dev?visual=reader-tables", {
    waitUntil: "domcontentloaded",
  });
  const tables = page.locator(
    '[data-playground-section="reader-tables"] table',
  );
  await expect(tables).toHaveCount(4);
  await waitForStableGeometry(page, tables);
  return {
    amounts: tables.nth(3),
    spans: tables.nth(1),
    tables,
    units: tables.nth(0),
    wide: tables.nth(2),
  };
};

/** The box a table scrolls in. */
const boxOf = (table: Locator) =>
  table.locator("xpath=ancestor::*[@data-reader-table][1]");

/** The height the scroll bar of a box takes, which is none while it is hidden. */
const barHeightOf = async (box: Locator) =>
  await box.evaluate((node) =>
    node instanceof HTMLElement ? node.offsetHeight - node.clientHeight : 0,
  );

/** Words drawn on more than one line, and how many words were measured. */
const wordsOf = async (tables: Locator) =>
  await tables.evaluateAll((elements) => {
    const broken: string[] = [];
    let measured = 0;
    for (const element of elements) {
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        for (const match of (node.textContent ?? "").matchAll(/\p{L}+/gu)) {
          const range = document.createRange();
          range.setStart(node, match.index);
          range.setEnd(node, match.index + match[0].length);
          const lines = new Set(
            [...range.getClientRects()].map(({ top }) => Math.round(top)),
          );
          measured += 1;
          if (lines.size > 1) {
            broken.push(match[0]);
          }
        }
      }
    }
    return { broken, measured };
  });

/** How far a table overflows its own box, and anything around that box. */
const overflowOf = async (table: Locator) =>
  await table.evaluate((element) => {
    const box = element.closest("[data-reader-table]");
    if (box === null) {
      throw new TypeError("The table stands outside its box");
    }
    // The copy link hangs in the margin beside every block, tables or not.
    for (const link of document.querySelectorAll("a[data-reader-chrome]")) {
      link.setAttribute("hidden", "");
    }
    let page = 0;
    for (
      let holder = box.parentElement;
      holder;
      holder = holder.parentElement
    ) {
      page = Math.max(page, holder.scrollWidth - holder.clientWidth);
    }
    return { box: box.scrollWidth - box.clientWidth, page };
  });

for (const width of [1280, 390, 320]) {
  test.describe(`at ${String(width)} px`, () => {
    test.use({ viewport: { width, height: 844 } });

    test("words stay whole and only a table's own box scrolls", async ({
      page,
    }) => {
      const { spans, tables, wide } = await openTables(page);
      const { broken, measured } = await wordsOf(tables);
      expect(measured).toBeGreaterThan(50);
      expect(broken).toEqual([]);

      const wideOverflow = await overflowOf(wide);
      expect(wideOverflow.box).toBeGreaterThan(0);
      expect(wideOverflow.page).toBe(0);
      expect((await overflowOf(spans)).box).toBe(0);
    });

    test("an amount stays on one line", async ({ page }) => {
      const { amounts } = await openTables(page);
      const lines = await amounts.evaluate((table) =>
        [...table.querySelectorAll("td")]
          .filter((cell) => /^\d/u.test(cell.textContent))
          .map((cell) => {
            const range = document.createRange();
            range.selectNodeContents(cell);
            const tops = [...range.getClientRects()].map(({ top }) =>
              Math.round(top),
            );
            return new Set(tops).size;
          }),
      );
      expect(lines).toEqual([1, 1, 1, 1, 1, 1, 1, 1]);
    });

    test("a table that goes on shows its scroll bar, takes focus and has a name", async ({
      page,
    }) => {
      const { amounts, spans, wide } = await openTables(page);
      for (const table of [spans, amounts, wide]) {
        const { box: overflow } = await overflowOf(table);
        const scrolls = overflow > 0;
        const box = boxOf(table);
        await expect
          .poll(async () => await barHeightOf(box))
          .toBe(scrolls ? 8 : 0);
        await expect(box).toHaveJSProperty("tabIndex", scrolls ? 0 : -1);
        if (scrolls) {
          await expect(box).toHaveAttribute("role", "group");
          await expect(box).toHaveAccessibleName(/^(Vyměřovací|Položka)/u);
        } else {
          await expect(box).not.toHaveAttribute("aria-label");
        }
      }

      // The widest table scrolls at every width: by keyboard, in its own box.
      const box = boxOf(wide);
      await box.focus();
      await page.keyboard.press("ArrowRight");
      await expect
        .poll(async () => await box.evaluate((node) => node.scrollLeft))
        .toBeGreaterThan(0);
    });

    test("a row of one cell covers the table, other rows do not", async ({
      page,
    }) => {
      const { units } = await openTables(page);
      const shares = await units.evaluate((table) => {
        const { width: tableWidth } = table.getBoundingClientRect();
        return [...table.querySelectorAll("tr")].map((row) => {
          const last = [...row.children].at(-1);
          return (last?.getBoundingClientRect().width ?? 0) / tableWidth;
        });
      });
      expect(shares.at(-1)).toBeCloseTo(1, 2);
      // The header ends two columns early; its last cell stays in its own.
      expect(shares.at(0)).toBeLessThan(0.25);
    });
  });
}

test("a note under the figures leaves the columns their share", async ({
  page,
}) => {
  const { units } = await openTables(page);
  const shares = await units.evaluate((table) => {
    const figures = table.querySelectorAll("tr").item(4);
    const { width } = table.getBoundingClientRect();
    return [...figures.children].map(
      (cell) => cell.getBoundingClientRect().width / width,
    );
  });
  expect(shares).toHaveLength(5);
  expect(Math.max(...shares)).toBeLessThan(0.5);
});

test("on paper a wide table shows no scroll bar and no fade", async ({
  page,
}) => {
  const { wide } = await openTables(page);
  const box = boxOf(wide);
  await expect.poll(async () => await barHeightOf(box)).toBe(8);
  await page.emulateMedia({ media: "print" });
  await expect.poll(async () => await barHeightOf(box)).toBe(0);
  await expect(box).toHaveCSS("overflow-x", "visible");
  await expect(box).toHaveCSS("mask-image", "none");
  // A table longer than a sheet goes on over the next one as a plain block.
  await expect(box).toHaveCSS("display", "block");
});

test("a table that widens after it was drawn gets its scroll bar", async ({
  page,
}) => {
  const { spans } = await openTables(page);
  const box = boxOf(spans);
  await expect(box).toHaveJSProperty("tabIndex", -1);
  await spans.evaluate((table) => table.style.setProperty("width", "3000px"));
  await expect.poll(async () => await barHeightOf(box)).toBe(8);
  await expect(box).toHaveAttribute("tabindex", "0");
});

for (const [change, rule] of [
  ["the reader narrows", "max-width: 320px !important"],
  ["the text grows", "--reader-text-scale: 8 !important"],
] as const) {
  test(`a table that stops fitting when ${change} gets its bar and keeps its place`, async ({
    page,
  }) => {
    const { units } = await openTables(page);
    const box = boxOf(units);
    await expect.poll(async () => await barHeightOf(box)).toBe(0);
    // What a landing and Find hold on to: the last cell, and a range in it.
    const held = await units.evaluateHandle((table) => {
      const cell = [...table.querySelectorAll("td")].at(-2);
      if (!cell) {
        throw new TypeError("The table has no cells");
      }
      const words = document
        .createTreeWalker(cell, NodeFilter.SHOW_TEXT)
        .nextNode();
      if (!words) {
        throw new TypeError("The cell has no text");
      }
      // Its first letter: a long cell of large text can outgrow the window.
      const range = document.createRange();
      range.setStart(words, 0);
      range.setEnd(words, 1);
      return { cell, range, text: range.toString() };
    });

    const style = await page.addStyleTag({
      content: `[data-playground-section="reader-tables"], [data-playground-section="reader-tables"] * { ${rule}; }`,
    });
    await expect.poll(async () => await barHeightOf(box)).toBe(8);
    await expect(box).toHaveJSProperty("tabIndex", 0);

    const landed = await held.evaluate(({ cell, range, text }) => {
      cell.scrollIntoView({ behavior: "instant", block: "center" });
      const view = cell.closest("[data-reader-table]")?.getBoundingClientRect();
      const { bottom, left, right, top } = range.getBoundingClientRect();
      return {
        connected: cell.isConnected,
        sideways: view && left >= view.left - 1 && right <= view.right + 1,
        text: range.toString() === text && text !== "",
        vertical: top >= 0 && bottom <= window.innerHeight,
      };
    });
    expect(landed).toEqual({
      connected: true,
      sideways: true,
      text: true,
      vertical: true,
    });

    await style.evaluate((node) => {
      if (node instanceof Element) {
        node.remove();
      }
    });
    await expect.poll(async () => await barHeightOf(box)).toBe(0);
    await expect(box).toHaveJSProperty("tabIndex", -1);
  });
}

test("high contrast draws the bar of a wide table in a system colour", async ({
  page,
}) => {
  const { wide } = await openTables(page);
  await page.emulateMedia({ forcedColors: "active" });
  const colours = await boxOf(wide).evaluate((node) => {
    const probe = document.createElement("i");
    probe.style.setProperty("color", "ButtonText");
    node.ownerDocument.body.append(probe);
    const expected = getComputedStyle(probe).color;
    probe.remove();
    const thumb = getComputedStyle(node, "::-webkit-scrollbar-thumb");
    return { expected, thumb: thumb.backgroundColor };
  });
  expect(colours.thumb).toBe(colours.expected);
});

test("the wheel and the arrow keys move a wide table, to its end", async ({
  page,
}) => {
  const { wide } = await openTables(page);
  const box = boxOf(wide);
  const places = async () =>
    await box.evaluate((node) => ({
      left: Math.abs(node.scrollLeft),
      rest: node.scrollWidth - node.clientWidth - Math.abs(node.scrollLeft),
      towardsEnd: getComputedStyle(node).direction === "rtl" ? -1 : 1,
    }));
  const { towardsEnd } = await places();

  await box.focus();
  await page.keyboard.press(towardsEnd === 1 ? "ArrowRight" : "ArrowLeft");
  await expect.poll(async () => (await places()).left).toBeGreaterThan(0);

  await wide.hover({ position: { x: 40, y: 40 } });
  await page.mouse.wheel(towardsEnd * 5000, 0);
  await expect.poll(async () => (await places()).rest).toBeLessThan(2);
  // Nothing more on that side: the edge is sharp there and fades on the other.
  const [start, end] =
    towardsEnd === 1
      ? ["--scroll-fade-left", "--scroll-fade-right"]
      : ["--scroll-fade-right", "--scroll-fade-left"];
  await expect(box).toHaveCSS(start, "64px");
  await expect(box).toHaveCSS(end, /^[01](?:\.\d+)?px$/u);
});

test.describe("in a low window", () => {
  test.use({ viewport: { width: 390, height: 400 } });

  test("in the middle of a tall table its edge still says there is more", async ({
    page,
  }) => {
    const { units } = await openTables(page);
    const box = boxOf(units);
    const view = await box.evaluate((node) => {
      const { height } = node.getBoundingClientRect();
      node.scrollIntoView({ behavior: "instant", block: "center" });
      const { bottom } = node.getBoundingClientRect();
      const style = getComputedStyle(node);
      return {
        barOutOfSight: bottom > window.innerHeight,
        fade: style.getPropertyValue(
          style.direction === "rtl"
            ? "--scroll-fade-left"
            : "--scroll-fade-right",
        ),
        masked: style.maskImage !== "none",
        tall: height > window.innerHeight,
      };
    });
    expect(view).toEqual({
      barOutOfSight: true,
      fade: expect.stringMatching(/^(?:[2-5]\d|6[0-4])(?:\.\d+)?px$/u),
      masked: true,
      tall: true,
    });
  });

  test("nothing moves while the page scrolls past the tables", async ({
    page,
  }) => {
    const { tables } = await openTables(page);
    const places = await tables.evaluateAll(async (elements) => {
      const scroller = (() => {
        for (
          let node = elements[0]?.parentElement;
          node;
          node = node.parentElement
        ) {
          if (
            node.scrollHeight > node.clientHeight &&
            /auto|scroll/u.test(getComputedStyle(node).overflowY) &&
            !Object.hasOwn(node.dataset, "readerTable")
          ) {
            return node;
          }
        }
        return document.documentElement;
      })();
      const seen = new Set<string>();
      const end = scroller.scrollHeight - scroller.clientHeight;
      for (let top = 0; top <= end; top += 60) {
        scroller.scrollTo({ behavior: "instant", top });
        // Two frames: one for the scroll, one for what it sets off.
        await new Promise<void>((resolve) => {
          requestAnimationFrame(() => {
            requestAnimationFrame(() => resolve());
          });
        });
        seen.add(
          JSON.stringify([
            scroller.scrollHeight,
            ...elements.map((element) =>
              Math.round(
                element.getBoundingClientRect().top + scroller.scrollTop,
              ),
            ),
          ]),
        );
      }
      return { end, seen: [...seen] };
    });
    expect(places.end).toBeGreaterThan(400);
    expect(places.seen).toHaveLength(1);
  });

  test("the page scrolls on under a pointer that rests on a table", async ({
    page,
  }) => {
    const { units } = await openTables(page);
    const top = async () =>
      await units.evaluate((table) => table.getBoundingClientRect().top);
    const before = await top();
    await units.hover({ position: { x: 40, y: 60 } });
    await page.mouse.wheel(0, 120);
    await expect.poll(top).toBeLessThan(before);
  });
});
