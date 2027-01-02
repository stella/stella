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
  await expect(tables).toHaveCount(5);
  await waitForStableGeometry(page, tables);
  return {
    amounts: tables.nth(3),
    grades: tables.nth(4),
    spans: tables.nth(1),
    tables,
    units: tables.nth(0),
    wide: tables.nth(2),
  };
};

/** The box a table scrolls in. */
const boxOf = (table: Locator) =>
  table.locator("xpath=ancestor::*[@data-reader-table][1]");

/** The fade beside the column that stays, where others have gone under it. */
const heldFadeOf = async (box: Locator) =>
  await box.evaluate((node) => {
    const edge = node.querySelector('[data-reader-held-column="1"]');
    if (edge === null) {
      throw new TypeError("No column of the table stays in view");
    }
    const { backgroundImage, content, width } = getComputedStyle(
      edge,
      "::after",
    );
    const { left, right } = edge.getBoundingClientRect();
    const view = node.getBoundingClientRect();
    return {
      atStart:
        getComputedStyle(node).direction === "rtl"
          ? Math.abs(view.right - right) < 1
          : Math.abs(left - view.left) < 1,
      fade:
        content === "none" || !backgroundImage.includes("gradient")
          ? "none"
          : width,
    };
  });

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

test("a table one pixel wider than a box of uneven width counts as fitting", async ({
  page,
}) => {
  const { spans } = await openTables(page);
  const box = boxOf(spans);
  await box.evaluate((node) => {
    if (node instanceof HTMLElement) {
      node.style.setProperty("width", "300.5px");
    }
  });
  await spans.evaluate((table) =>
    table.style.setProperty("width", "calc(100% + 1px)"),
  );
  await expect.poll(async () => (await overflowOf(spans)).box).toBe(1);
  await waitForStableGeometry(page, box);
  await expect(box).toHaveJSProperty("tabIndex", -1);
  await expect(box).toHaveCSS("mask-image", "none");

  await spans.evaluate((table) =>
    table.style.setProperty("width", "calc(100% + 3px)"),
  );
  await expect(box).toHaveJSProperty("tabIndex", 0);
});

test("high contrast draws the bar of a wide table in a system colour, also under the pointer", async ({
  page,
}) => {
  const { wide } = await openTables(page);
  const box = boxOf(wide);
  await page.emulateMedia({ forcedColors: "active" });
  const { bar, sample } = await box.evaluate((node) => {
    node.scrollIntoView({ behavior: "instant", block: "center" });
    // The same colour painted on the page's own: a system colour can be
    // translucent, so only what is drawn compares.
    const paper = document.createElement("div");
    paper.style.setProperty("background-color", "Canvas");
    paper.style.setProperty("inset", "0 auto auto 0");
    paper.style.setProperty("position", "fixed");
    const ink = document.createElement("div");
    ink.style.setProperty("background-color", "ButtonText");
    ink.style.setProperty("height", "20px");
    ink.style.setProperty("width", "20px");
    paper.append(ink);
    document.body.append(paper);
    // On the thumb, which starts where the text does.
    const { bottom, left } = node.getBoundingClientRect();
    return {
      bar: { x: Math.round(left + 40), y: Math.round(bottom - 4) },
      sample: { x: 10, y: 10 },
    };
  });
  const drawnAt = async (point: { x: number; y: number }) => {
    const png = await page.screenshot({
      clip: { height: 1, width: 1, ...point },
    });
    return await page.evaluate(async (base64) => {
      const image = new Image();
      image.src = `data:image/png;base64,${base64}`;
      await image.decode();
      const context = document.createElement("canvas").getContext("2d");
      context?.drawImage(image, 0, 0);
      return [...(context?.getImageData(0, 0, 1, 1).data ?? [])].join(" ");
    }, png.toString("base64"));
  };
  const expected = await drawnAt(sample);
  await expect.poll(async () => await drawnAt(bar)).toBe(expected);
  await page.mouse.move(bar.x, bar.y);
  await expect.poll(async () => await drawnAt(bar)).toBe(expected);
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  for (const { direction, end, key, nth, section, start, towardsEnd } of [
    {
      direction: "ltr",
      end: "--scroll-fade-right",
      key: "ArrowRight",
      nth: 2,
      section: "reader-tables",
      start: "--scroll-fade-left",
      towardsEnd: 1,
    },
    {
      direction: "rtl",
      end: "--scroll-fade-left",
      key: "ArrowLeft",
      nth: 0,
      section: "reader-tables-rtl",
      start: "--scroll-fade-right",
      towardsEnd: -1,
    },
  ] as const) {
    test(`the wheel and the arrow keys move a wide ${direction} table to its end, and the fade changes sides`, async ({
      page,
    }) => {
      await openTables(page);
      const table = page
        .locator(`[data-playground-section="${section}"] table`)
        .nth(nth);
      const scroller = boxOf(table);
      const places = async () =>
        await scroller.evaluate((node) => ({
          left: Math.abs(node.scrollLeft),
          rest: node.scrollWidth - node.clientWidth - Math.abs(node.scrollLeft),
        }));
      await expect(scroller).toHaveCSS("direction", direction);
      await expect(scroller).toHaveCSS(start, "0px");
      await expect(scroller).toHaveCSS(end, "64px");
      expect(await heldFadeOf(scroller)).toEqual({
        atStart: true,
        fade: "none",
      });

      // Over the table's start, which is in view: hovering a point outside the
      // box would scroll it there, and the wheel would have nothing to do.
      const width = await scroller.evaluate((node) => node.clientWidth);
      await scroller.hover({
        position: { x: towardsEnd === 1 ? 40 : width - 40, y: 40 },
      });
      expect((await places()).left).toBe(0);
      await page.mouse.wheel(towardsEnd * 5000, 0);
      await expect.poll(async () => (await places()).rest).toBeLessThan(2);
      // The first column stays, so the fade stands beside it and not over it.
      await expect
        .poll(async () => await heldFadeOf(scroller))
        .toEqual({ atStart: true, fade: "32px" });
      await expect(scroller).toHaveCSS(start, "0px");
      // Nothing more on that side: the edge is sharp there.
      await expect(scroller).toHaveCSS(end, /^[01](?:\.\d+)?px$/u);

      await scroller.evaluate((node) => {
        node.scrollTo({ behavior: "instant", left: 0 });
      });
      await expect.poll(async () => (await places()).left).toBe(0);
      await expect
        .poll(async () => await heldFadeOf(scroller))
        .toEqual({ atStart: true, fade: "none" });
      await scroller.focus();
      await page.keyboard.press(key);
      await expect.poll(async () => (await places()).left).toBeGreaterThan(0);
    });
  }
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

/** The first colour painted behind a node, its own left out. */
const surfaceOf = async (box: Locator) =>
  await box.evaluate((node) => {
    const held = node.querySelector('[data-reader-held-column="1"]');
    if (held === null) {
      throw new TypeError("No column of the table stays in view");
    }
    const painted = (element: Element) =>
      getComputedStyle(element).backgroundColor;
    let around = held.parentElement;
    while (around && painted(around) === "rgba(0, 0, 0, 0)") {
      around = around.parentElement;
    }
    return { around: around && painted(around), held: painted(held) };
  });

for (const surface of ["its paper", "the page"] as const) {
  test(`the column that stays has the colour of ${surface}`, async ({
    page,
  }) => {
    const { wide } = await openTables(page);
    const box = boxOf(wide);
    await expect(box).toHaveAttribute("data-reader-held", "first");
    if (surface === "the page") {
      await page
        .locator('[data-playground-section="reader-tables"]')
        .evaluate((section) => section.classList.remove("reader-paper"));
    }
    const { around, held } = await surfaceOf(box);
    expect(around).not.toBeNull();
    expect(held).toBe(around ?? "");
  });
}

test.describe("with a column that stays, on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  for (const { nth, section } of [
    { nth: 2, section: "reader-tables" },
    { nth: 0, section: "reader-tables-rtl" },
  ]) {
    test(`a cell brought into view stands clear of it in ${section}`, async ({
      page,
    }) => {
      await openTables(page);
      const box = boxOf(
        page.locator(`[data-playground-section="${section}"] table`).nth(nth),
      );
      await expect(box).toHaveAttribute("data-reader-held", "first");
      const clearance = await box.evaluate(async (node) => {
        const held = node.querySelector('[data-reader-held-column="1"]');
        const target = node.querySelectorAll("tr").item(1).children.item(3);
        if (held === null || target === null) {
          throw new TypeError("The table has no such cell");
        }
        const isRtl = getComputedStyle(node).direction === "rtl";
        node.scrollTo({
          behavior: "instant",
          left: isRtl ? -node.scrollWidth : node.scrollWidth,
        });
        await new Promise((resolve) => {
          requestAnimationFrame(() => {
            requestAnimationFrame(resolve);
          });
        });
        target.scrollIntoView({
          behavior: "instant",
          block: "nearest",
          inline: "nearest",
        });
        const edge = held.getBoundingClientRect();
        const cell = target.getBoundingClientRect();
        return isRtl ? edge.left - cell.right : cell.left - edge.right;
      });
      // The whole fade, give or take a rounded pixel.
      expect(clearance).toBeGreaterThan(30);
    });
  }
});

/** How many lines cross a picture down the column of pixels at each place. */
const linesIn = async (page: Page, picture: Buffer, places: number[]) =>
  await page.evaluate(
    async ({ at, source }) => {
      const image = new Image();
      image.src = source;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = image.width;
      canvas.height = image.height;
      const context = canvas.getContext("2d");
      if (context === null) {
        throw new TypeError("The browser draws no canvas");
      }
      context.drawImage(image, 0, 0);
      return at.map((x) => {
        const { data } = context.getImageData(x, 0, 1, image.height);
        const ground = data[0] ?? 0;
        const isLine = (y: number) =>
          Math.abs((data[y * 4] ?? ground) - ground) > 3;
        return Array.from({ length: image.height }, (_, y) => y).filter(
          (y) => isLine(y) && !isLine(y - 1),
        ).length;
      });
    },
    {
      at: places,
      source: `data:image/png;base64,${picture.toString("base64")}`,
    },
  );

test.describe("with two columns that stay, on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("two columns stay side by side, and the fade stands beside the second", async ({
    page,
  }) => {
    const { grades } = await openTables(page);
    const box = boxOf(grades);
    await expect(box).toHaveAttribute("data-reader-held", "both");
    const placesAt = async (share: number) =>
      await box.evaluate(async (node, part) => {
        const isRtl = getComputedStyle(node).direction === "rtl";
        const end = (node.scrollWidth - node.clientWidth) * part;
        node.scrollTo({ behavior: "instant", left: isRtl ? -end : end });
        await new Promise((resolve) => {
          requestAnimationFrame(() => {
            requestAnimationFrame(resolve);
          });
        });
        const row = node.querySelectorAll("tr").item(2);
        const view = node.getBoundingClientRect();
        const [first, second] = [...row.children].map((cell) => {
          const { left, right, width } = cell.getBoundingClientRect();
          return {
            start: isRtl ? view.right - right : left - view.left,
            width,
          };
        });
        if (first === undefined || second === undefined) {
          throw new TypeError("The row has no two columns");
        }
        const fadeOf = (cell: Element | null) =>
          cell === null ? "" : getComputedStyle(cell, "::after").content;
        return {
          // At most a rounded pixel of the second goes under the first.
          isClosed: Math.abs(second.start - first.start - first.width) < 1.01,
          firstFades: fadeOf(row.children.item(0)) !== "none",
          secondFades: fadeOf(row.children.item(1)) !== "none",
          start: Math.round(first.start),
          style: node.getAttribute("style"),
        };
      }, share);
    const still = { firstFades: false, isClosed: true, start: 0 };
    expect(await placesAt(0)).toMatchObject({ ...still, secondFades: false });
    const middle = await placesAt(0.4);
    expect(middle).toMatchObject({ ...still, secondFades: true });
    // Every cell inherits the box's style: between its ends it does not change.
    expect((await placesAt(0.6)).style).toBe(middle.style);
    expect(await placesAt(1)).toMatchObject({ ...still, secondFades: true });
  });

  test("every row keeps its line where the first columns stay", async ({
    page,
  }) => {
    const { grades } = await openTables(page);
    const box = boxOf(grades);
    await grades.evaluate((table) => {
      for (const cell of table.querySelectorAll<HTMLElement>("td, th")) {
        cell.style.color = "transparent";
      }
    });
    // The rows are no whole number of pixels high, so where they start decides
    // which of them would cover the line above.
    for (const offset of [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9]) {
      await box.evaluate((node, top) => {
        node.style.marginTop = `${top}px`;
        node.scrollIntoView({ behavior: "instant", block: "center" });
        const isRtl = getComputedStyle(node).direction === "rtl";
        node.scrollTo({ behavior: "instant", left: isRtl ? -140 : 140 });
      }, offset);
      await expect(box).toHaveAttribute("data-reader-scrolled", "");
      const picture = await box.screenshot({ scale: "css" });
      // In the padding of the first column, and in the middle of the others.
      const places = await box.evaluate((node) => {
        const { clientWidth: width } = node;
        const isRtl = getComputedStyle(node).direction === "rtl";
        return [isRtl ? width - 6 : 6, Math.round(width * 0.6)];
      });
      const [held, middle] = await linesIn(page, picture, places);
      expect({ held, middle, offset }).toEqual({
        held: 4,
        middle: 4,
        offset,
      });
    }
  });
});

test("amounts line up by their last digit, under a heading that does too", async ({
  page,
}) => {
  const { grades } = await openTables(page);
  const ends = await grades.evaluate((table) =>
    [...table.querySelectorAll("tr")].map((row) =>
      [...row.children].slice(2).map((cell) => {
        const range = document.createRange();
        range.selectNodeContents(cell);
        return Math.round(
          cell.getBoundingClientRect().right -
            range.getBoundingClientRect().right,
        );
      }),
    ),
  );
  expect(ends).toHaveLength(4);
  // The cell's own padding, and nothing beside it.
  expect(new Set(ends.flat())).toEqual(new Set([12]));
});

test("the row under the pointer is marked, its column that stays too", async ({
  browserName,
  page,
}) => {
  test.skip(browserName === "firefox", "a headless Firefox has no pointer");
  const { grades } = await openTables(page);
  const rows = grades.locator("tr");
  const marked = async () =>
    await rows.evaluateAll((elements) =>
      elements.map((row) =>
        [...row.children].every(
          (cell) => getComputedStyle(cell).backgroundImage !== "none",
        ),
      ),
    );
  await page.mouse.move(0, 0);
  expect(await marked()).toEqual([false, false, false, false]);
  await rows.nth(2).locator("td").nth(1).hover();
  await expect.poll(marked).toEqual([false, false, true, false]);
});

test("a copied table reaches the clipboard with its spans, as text and as HTML", async ({
  browserName,
  context,
  page,
}) => {
  test.skip(browserName !== "chromium", "only Chromium lets a test read it");
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const { amounts } = await openTables(page);
  await amounts.evaluate((table) => {
    const [broken, formula] = table.querySelectorAll("tr").item(1).children;
    broken?.append(document.createElement("br"), "a zisku");
    formula?.replaceChildren("=1+1");
  });
  await amounts.hover();
  const button = amounts
    .locator("xpath=ancestor::*[@data-reader-table-block][1]")
    .getByRole("button")
    .first();
  const label = (await button.getAttribute("aria-label")) ?? "";
  // Each of a law's tables has a name of its own, which its box has as well.
  expect(label).toContain(": Položka, Základ, Sazba, Částka v Kč");
  await button.click();
  // The button says so once the clipboard is written.
  await expect(button).not.toHaveAttribute("aria-label", label);
  const spoken = button.locator("xpath=following-sibling::*[@aria-live]");
  await expect(spoken).not.toBeEmpty();
  const { cells, plain, styleOfFormula } = await page.evaluate(async () => {
    const [item] = await navigator.clipboard.read();
    const textOf = async (type: string) =>
      item?.types.includes(type) ? await (await item.getType(type)).text() : "";
    const html = new DOMParser().parseFromString(
      await textOf("text/html"),
      "text/html",
    );
    return {
      cells: [...html.querySelectorAll("tr")].map((row) =>
        [...row.children].map((cell) => ({
          span: cell.getAttribute("colspan"),
          text: cell.innerHTML,
        })),
      ),
      plain: await textOf("text/plain"),
      styleOfFormula:
        html
          .querySelector("tr:nth-of-type(2) > :nth-child(2)")
          ?.getAttribute("style") ?? "",
    };
  });
  expect(plain.split(/\r?\n/u)).toEqual([
    "Položka\tZáklad\tSazba\tČástka v Kč",
    "Náhrada škody a zisku\t=1+1\t14,25 %\t17 100",
    "Náklady řízení\t3 000\t30 %\t900",
    "Soudní poplatek\t1 000",
    "Celkem\t\t\t19 000",
  ]);
  expect(cells.at(1)?.slice(0, 2)).toEqual([
    { span: null, text: "Náhrada škody<br>a zisku" },
    { span: null, text: "=1+1" },
  ]);
  expect(cells.at(-1)).toEqual([
    { span: "3", text: "Celkem" },
    { span: null, text: "19 000" },
  ]);
  expect(styleOfFormula).toContain("mso-number-format");
});
