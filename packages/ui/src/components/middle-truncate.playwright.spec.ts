import { expect, type Page, test } from "@playwright/test";
import * as fc from "fast-check";

const fixturePath = "/src/components/fixtures/middle-truncate.fixture.html";

test.use({
  viewport: { width: 1280, height: 800 },
  deviceScaleFactor: 1,
});

const openFixture = async (page: Page, query = "") => {
  await page.addInitScript(() => {
    window.addEventListener("error", ({ message }) => {
      document.documentElement.dataset["testError"] = message;
    });
  });
  await page.goto(`${fixturePath}${query}`, { waitUntil: "domcontentloaded" });
  await expect(
    page.locator("[data-slot=middle-truncate]").first(),
  ).toBeVisible();
};

const setFrameWidth = async (page: Page, width: number) =>
  await page.getByTestId("frame").evaluate(async (frame, inlineSize) => {
    if (frame instanceof HTMLElement) {
      frame.style.inlineSize = `${String(inlineSize)}px`;
    }
    // Complete the frame that delivers resize notifications, then its paint.
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => resolve());
      });
    });
  }, width);

/**
 * The distance between the tail's leading edge (its ellipsis) and the end of
 * the last whole grapheme that fits inside the head's box, measured from the
 * text itself. Flush means under a pixel: no blank slack and no half glyph
 * before the ellipsis.
 *
 * A grapheme fits only when it ends inside the box. Both edges come from the
 * same layout, so an allowance here would count a grapheme that overflows by
 * a fraction of a pixel as whole, while the component clips it.
 */
const measureCut = async (page: Page) =>
  await page.locator("[data-slot=middle-truncate]").evaluate((root) => {
    const [head, tail] = root.children;
    const text = head?.firstChild;
    if (
      !(head instanceof HTMLElement) ||
      !(tail instanceof HTMLElement) ||
      !(text instanceof Text)
    ) {
      return null;
    }
    const rtl = getComputedStyle(head).direction === "rtl";
    const headBox = head.getBoundingClientRect();
    const range = document.createRange();
    let visibleEnd = rtl ? headBox.right : headBox.left;
    let offset = 0;
    const segments = new Intl.Segmenter(undefined, {
      granularity: "grapheme",
    }).segment(text.data);
    for (const { segment } of segments) {
      offset += segment.length;
      range.setStart(text, 0);
      range.setEnd(text, offset);
      const rect = range.getBoundingClientRect();
      const fits = rtl
        ? rect.left >= headBox.left
        : rect.right <= headBox.right;
      if (!fits) {
        break;
      }
      visibleEnd = rtl ? rect.left : rect.right;
    }
    const tailBox = tail.getBoundingClientRect();
    const tailStart = rtl ? tailBox.right : tailBox.left;
    return {
      gap: Math.abs(tailStart - visibleEnd),
      overflowing: Object.hasOwn(head.dataset, "overflow"),
      text: root.textContent,
    };
  });

for (const rtl of [false, true]) {
  const query = rtl ? "?rtl=true" : "";
  const label = rtl ? "right to left" : "left to right";

  test(`shows the whole value when it fits (${label})`, async ({ page }) => {
    await openFixture(page, query);
    await expect(page.locator("[data-overflow]")).toHaveCount(0);
  });

  test(`cuts the middle flush against the ellipsis (${label})`, async ({
    page,
  }) => {
    await openFixture(page, query);
    for (const width of [180, 163, 141]) {
      await setFrameWidth(page, width);
      await expect(page.locator("[data-overflow]")).toHaveCount(1);
      await expect
        .poll(async () => (await measureCut(page))?.gap ?? Infinity)
        .toBeLessThan(1);
    }
    await expect(page.locator("html")).not.toHaveAttribute("data-test-error");
  });

  test(`drops the ellipsis once the value fits again (${label})`, async ({
    page,
  }) => {
    await openFixture(page, query);
    await setFrameWidth(page, 150);
    await expect(page.locator("[data-overflow]")).toHaveCount(1);
    await setFrameWidth(page, 600);
    await expect(page.locator("[data-overflow]")).toHaveCount(0);
    await expect(page.locator("html")).not.toHaveAttribute("data-test-error");
  });
}

/**
 * How far the tail's trailing end (the extension) sits inside the root's
 * clip, negative when the root cuts it off, and whether the text alone would
 * fill more than the root.
 */
const measureTailEnd = async (page: Page) =>
  await page.locator("[data-slot=middle-truncate]").evaluate((root) => {
    const tailText =
      root.lastElementChild?.firstElementChild?.firstElementChild;
    if (!(tailText instanceof HTMLElement)) {
      return null;
    }
    const rtl = getComputedStyle(tailText).direction === "rtl";
    const rootBox = root.getBoundingClientRect();
    const tailBox = tailText.getBoundingClientRect();
    return {
      inside: rtl ? tailBox.left - rootBox.left : rootBox.right - tailBox.right,
      tailWider: tailBox.width > rootBox.width,
    };
  });

for (const rtl of [false, true]) {
  const query = rtl ? "?rtl=true" : "";
  const label = rtl ? "right to left" : "left to right";

  test(`keeps the extension visible when the tail is wider than the row (${label})`, async ({
    page,
  }) => {
    await openFixture(page, query);
    await setFrameWidth(page, 40);
    await expect(page.locator("[data-overflow]")).toHaveCount(1);
    await expect
      .poll(async () => await measureTailEnd(page))
      .toMatchObject({ tailWider: true });
    await expect
      .poll(async () => Math.abs((await measureTailEnd(page))?.inside ?? 99))
      .toBeLessThan(1);
    await expect(page.locator("html")).not.toHaveAttribute("data-test-error");
  });
}

test("keeps the full value as the text and accessible name", async ({
  page,
}) => {
  await openFixture(page);
  await setFrameWidth(page, 150);
  const cut = await measureCut(page);
  expect(cut?.overflowing).toBe(true);
  expect(cut?.text).toBe("Smlouva o dílo – revize klienta.docx");
});

const latinWord = fc.constantFrom(
  "Agreement",
  "revize",
  "v3",
  "2026",
  "Příloha",
  "a",
  "klienta👩‍⚖️",
);
const arabicWord = fc.constantFrom("عقد", "العميل", "النهائي", "مراجعة");
const separator = fc.constantFrom(" ", "_", "-", " – ");
const extension = fc.constantFrom(".docx", ".pdf", ".tar.gz", "");

const nameOf = (word: fc.Arbitrary<string>) =>
  fc
    .tuple(
      word,
      fc.array(fc.tuple(separator, word), { maxLength: 6 }),
      extension,
    )
    .map(
      ([first, rest, end]) =>
        `${first}${rest.map((part) => part.join("")).join("")}${end}`,
    );

const drawNames = async (): Promise<string[]> =>
  [
    "Share_Acquisition_Agreement.pdf",
    "عقد-klienta-final.docx",
    "عقد الخدمات 20261223",
    ...(await fc.sample(
      fc.oneof(
        nameOf(latinWord),
        nameOf(arabicWord),
        nameOf(fc.oneof(latinWord, arabicWord)),
      ),
      { seed: 20_261_223, numRuns: 80 },
    )),
  ].filter((name, index, all) => all.indexOf(name) === index);

/**
 * What each name breaks at the widths its frames have now: the ellipsis shows
 * exactly when the name does not fit, inside the box, and the name's last
 * character is never cut.
 */
const brokenNames = async (page: Page) =>
  await page.locator("[data-slot=middle-truncate]").evaluateAll((roots) =>
    roots.flatMap((root) => {
      const texts: Text[] = [];
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        if (walker.currentNode instanceof Text) {
          texts.push(walker.currentNode);
        }
      }
      const frame = root.parentElement;
      const last = texts.at(-1);
      const tail = root.lastElementChild;
      const clip = tail?.firstElementChild;
      if (last === undefined || frame === null || !tail || !clip) {
        return [`${root.textContent}: not measurable`];
      }
      const range = document.createRange();
      let fullWidth = 0;
      for (const text of texts) {
        range.selectNodeContents(text);
        fullWidth += range.getBoundingClientRect().width;
      }
      const box = root.getBoundingClientRect();
      const overflow = fullWidth - frame.getBoundingClientRect().width;
      const describe = (fault: string) =>
        `${root.textContent} at ${String(frame.clientWidth)}px: ${fault}`;
      const faults: string[] = [];

      // The ellipsis opens the tail, on the side the tail starts at.
      const { content } = getComputedStyle(tail, "::before");
      const hasEllipsis = content.includes("…");
      const tailBox = tail.getBoundingClientRect();
      const clipBox = clip.getBoundingClientRect();
      const [from, to] =
        getComputedStyle(tail).direction === "rtl"
          ? [clipBox.right, tailBox.right]
          : [tailBox.left, clipBox.left];
      if (overflow > 1) {
        if (!hasEllipsis || to - from < 1) {
          faults.push(describe("cut without an ellipsis"));
        }
        if (from < box.left - 1 || to > box.right + 1) {
          faults.push(describe("the ellipsis is outside the box"));
        }
      } else if (overflow < 0 && hasEllipsis) {
        faults.push(describe("an ellipsis on a whole name"));
      }

      const graphemes = Array.from(
        new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(
          last.data,
        ),
      );
      range.setStart(last, graphemes.at(-1)?.index ?? 0);
      range.setEnd(last, last.length);
      const end = range.getBoundingClientRect();
      if (
        end.left < Math.max(box.left, clipBox.left) - 1 ||
        end.right > Math.min(box.right, clipBox.right) + 1
      ) {
        faults.push(describe("the end is cut"));
      }

      const [first] = texts;
      if (first !== undefined && first !== last) {
        range.selectNodeContents(first);
        const head = range.getBoundingClientRect();
        range.selectNodeContents(last);
        if (Math.abs(head.bottom - range.getBoundingClientRect().bottom) > 1) {
          faults.push(describe("the parts stand on different lines"));
        }
      }
      return faults;
    }),
  );

test("a cut name always shows its ellipsis and its end", async ({ page }) => {
  const names = await drawNames();
  const query = new URLSearchParams(names.map((name) => ["name", name]));
  await openFixture(page, `?${query.toString()}`);
  await expect(page.locator("[data-slot=middle-truncate]")).toHaveCount(
    names.length,
  );
  for (const width of [420, 260, 200, 160, 130, 112, 96, 80, 64, 52, 40]) {
    await page.getByTestId("frame").evaluateAll(async (frames, inlineSize) => {
      for (const frame of frames) {
        if (frame instanceof HTMLElement) {
          frame.style.inlineSize = `${String(inlineSize)}px`;
        }
      }
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => resolve());
        });
      });
    }, width);
    await expect.poll(async () => await brokenNames(page)).toEqual([]);
  }
  await expect(page.locator("html")).not.toHaveAttribute("data-test-error");
});
