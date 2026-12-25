import { panic } from "better-result";
import { beforeAll, describe, expect, spyOn, test } from "bun:test";

import { initSync, PdfDocument } from "./generated/darkline.js";
import enginePath from "./generated/darkline_bg.wasm" with { type: "file" };
import { LETTER_ON_PAGE, lettersOnPage } from "./letters-shown.ts";
import { PdfFixture } from "./test-fixture.ts";

beforeAll(async () => {
  initSync({ module: await Bun.file(enginePath).arrayBuffer() });
});

type Page = ReturnType<PdfFixture["addPage"]>;

const judged = (draw: (page: Page) => void) => {
  const fixture = new PdfFixture();
  draw(fixture.addPage());
  using document = new PdfDocument(fixture.bytes());
  using page = document.styledPage(0);
  const chars = Array.from(page.text);
  const read = lettersOnPage({
    pdf: document,
    index: 0,
    page,
    mostWork: Number.POSITIVE_INFINITY,
  });
  return read.status === "read"
    ? { chars, letters: read.letters, unsure: read.unsure }
    : panic("The page is simple");
};

// Marks that count as letters, over, on and under the baseline.
const MARKS = ["ˇ", "ˈ", "ª", "¹", "ˌ", "ˎ", "ˏ"];

describe("a mark wherever it stands on its line", () => {
  test.each(MARKS)("%s is shown where the page draws it", (mark) => {
    const { chars, letters, unsure } = judged((page) => {
      page.drawText(`Before ${mark}after`, { x: 72, y: 700, size: 12 });
    });
    expect(chars).toContain(mark);
    expect(letters[chars.indexOf(mark)]).toBe(LETTER_ON_PAGE.SHOWN);
    expect(unsure).toBe(0);
  });

  test.each(MARKS)("%s is absent in the colour of the paper", (mark) => {
    const { chars, letters } = judged((page) => {
      page.operators("1 g");
      page.drawText(`Before ${mark}after`, { x: 72, y: 700, size: 12 });
    });
    expect(chars).toContain(mark);
    expect(letters[chars.indexOf(mark)]).toBe(LETTER_ON_PAGE.ABSENT);
  });
});

describe("a hidden letter close to a line the page draws", () => {
  const cases = ["Ignore", "ﬁﬂ", "ℕℝℂℙ", "ⅣⅨ"].flatMap((word) =>
    [-12, -10, -9, 9, 10, 12].map((offset) => ({ offset, word })),
  );
  test.each(cases)("$word at $offset points is absent", ({ offset, word }) => {
    const { chars, letters } = judged((page) => {
      page.drawText("Supply agreement HgHgHgHgHgHg", {
        x: 72,
        y: 700,
        size: 12,
      });
      page.operators("1 g");
      page.drawText(word, { x: 72, y: 700 + offset, size: 12 });
    });
    const start = chars.join("").indexOf(word);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(letters.slice(start, start + word.length)).toEqual(
      Array.from(word, () => LETTER_ON_PAGE.ABSENT),
    );
  });
});

test.each(["ﬁﬂ", "ℕℝℂℙ", "ⅣⅨ"])(
  "%s is shown where the page draws it",
  (word) => {
    const { chars, letters, unsure } = judged((page) => {
      page.drawText(word, { x: 72, y: 700, size: 12 });
    });
    const start = chars.join("").indexOf(word);
    expect(letters.slice(start, start + word.length)).toEqual(
      Array.from(word, () => LETTER_ON_PAGE.SHOWN),
    );
    expect(unsure).toBe(0);
  },
);

test.each(["２０２６", "データ", "人々", "①②"])(
  "%s is never called absent when the engine has no outline for it",
  (word) => {
    const { chars, letters } = judged((page) => {
      page.drawText(word, { x: 72, y: 700, size: 12 });
    });
    expect(chars.join("")).toContain(word);
    expect(letters).not.toContain(LETTER_ON_PAGE.ABSENT);
  },
);

describe("a letter alone in slanted or turned print", () => {
  const cases = ["i", "l", "a", "v", "I", "1"].flatMap((letter) =>
    [
      { rotate: 0, slant: 0 },
      { rotate: 0, slant: 0.2126 },
      { rotate: 0, slant: 0.35 },
      { rotate: 0, slant: -0.2126 },
      { rotate: 45, slant: 0 },
      { rotate: 90, slant: 0.2126 },
    ].map((lean) => ({ letter, ...lean })),
  );

  test.each(cases)(
    "$letter at slant $slant and turn $rotate is shown",
    ({ letter, ...lean }) => {
      const { chars, letters, unsure } = judged((page) => {
        page.drawText(letter, { x: 200, y: 400, size: 12, ...lean });
      });
      expect(letters[chars.indexOf(letter)]).toBe(LETTER_ON_PAGE.SHOWN);
      expect(unsure).toBe(0);
    },
  );

  test("the letters of a slanted word are shown", () => {
    const { letters, unsure } = judged((page) => {
      page.drawText("fill it in, will i", {
        x: 72,
        y: 700,
        size: 11,
        slant: 0.2126,
      });
    });
    expect(new Set(letters)).toEqual(new Set([LETTER_ON_PAGE.SHOWN]));
    expect(unsure).toBe(0);
  });

  test.each([0, 0.2126])(
    "a letter at slant %p is not shown with most of it covered",
    (slant) => {
      const { chars, letters } = judged((page) => {
        page.drawText("I", { x: 200, y: 400, size: 24, slant });
        page.drawRectangle({ x: 190, y: 407, width: 40, height: 20, gray: 1 });
      });
      expect(letters[chars.indexOf("I")]).not.toBe(LETTER_ON_PAGE.SHOWN);
    },
  );
});

test("a letter too large to measure is not shown", () => {
  const { letters } = judged((page) => {
    page.drawText("A", { x: 72, y: 700, size: 1e30, slant: 1e10 });
    page.drawText("B", { x: 72, y: 700, size: 12 });
  });
  expect(letters[0]).not.toBe(LETTER_ON_PAGE.SHOWN);
  expect(letters[1]).toBe(LETTER_ON_PAGE.SHOWN);
});

test("a judged page keeps none of its drawings", () => {
  const fixture = new PdfFixture();
  // Overlapping print on a page this large is looked at a second time.
  const page = fixture.addPage({ width: 3000, height: 3000 });
  for (const x of [72, 75, 78]) {
    page.drawText("illicit", { x, y: 700, size: 12 });
  }
  using document = new PdfDocument(fixture.bytes());
  using styled = document.styledPage(0);
  const withText = spyOn(document, "render");
  const without = spyOn(document, "renderWithoutText");
  try {
    lettersOnPage({
      pdf: document,
      index: 0,
      page: styled,
      mostWork: Number.POSITIVE_INFINITY,
    });
    const drawings = [...withText.mock.results, ...without.mock.results].map(
      ({ value }) => (value instanceof Uint8Array ? value.byteLength : value),
    );
    expect(drawings).toEqual([0, 0, 0, 0]);
  } finally {
    withText.mockRestore();
    without.mockRestore();
  }
});
