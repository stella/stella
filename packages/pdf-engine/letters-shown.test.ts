import { panic } from "better-result";
import { beforeAll, describe, expect, test } from "bun:test";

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
  const read = lettersOnPage(document, 0, page);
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
