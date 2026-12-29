import { panic } from "better-result";
import { beforeAll, describe, expect, spyOn, test } from "bun:test";

import { initSync, PdfDocument } from "./generated/darkline.js";
import enginePath from "./generated/darkline_bg.wasm" with { type: "file" };
import { LETTER_ON_PAGE, lettersOnPage } from "./letters-shown.ts";
import { PdfFixture, pdfObjects, pdfStream } from "./test-fixture.ts";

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

describe("a page's text is what its glyphs say", () => {
  const utf16 = (text: string) =>
    Buffer.from(text, "utf16le").swap16().toString("hex");
  const BOX = "1000 0 0 0 1000 700 d1 0 0 1000 700 re f";
  const NOTHING = "1000 0 0 0 1000 700 d1";
  // Code 1 of the font /T has no character; /M reads X as ARABIC and Y as LIGATURE.
  const ARABIC = "\u0628";
  const LIGATURE = "\uFB01";
  const UNMAPPED = "/T 20 Tf <01> Tj";
  const DRAWN = {
    "one sign, filled": { sign: BOX, draw: UNMAPPED, text: "" },
    "one sign, empty": { sign: NOTHING, draw: UNMAPPED, text: "" },
    "three signs": { sign: BOX, draw: "/T 20 Tf <010101> Tj", text: "" },
    "a sign after a letter": {
      sign: BOX,
      draw: `/F 20 Tf (a) Tj ${UNMAPPED}`,
      text: "a",
    },
    "a letter": { sign: BOX, draw: "/F 20 Tf (a) Tj", text: "a" },
    "a hyphen": { sign: BOX, draw: "/F 20 Tf (-) Tj", text: "-" },
    "an Arabic letter": {
      sign: BOX,
      draw: "/M 20 Tf (X) Tj",
      text: ARABIC,
    },
    "a ligature": { sign: BOX, draw: "/M 20 Tf (Y) Tj", text: LIGATURE },
  };
  const PROPERTIES = [
    "WORD",
    "aWORD",
    "two words",
    "fi",
    "\u00AD",
    `${ARABIC}\u0629\u062A`,
  ];

  /** The places a file can say what a marked part of a page stands for. */
  type Marking = {
    before: string;
    after: string;
    list?: string;
    element?: string;
  };
  const WAYS: Record<string, (words: string) => Marking> = {
    "in the content": (words) => ({
      before: `/Span << /ActualText ${words} /Alt ${words} /E ${words} >> BDC`,
      after: "EMC",
    }),
    "in a named list": (words) => ({
      before: "/Span /P BDC",
      after: "EMC",
      list: `/ActualText ${words}`,
    }),
    nested: (words) => ({
      before: `/Span << /ActualText ${words} >> BDC /Span << /ActualText ${words} >> BDC`,
      after: "EMC EMC",
    }),
    "on a structure element": (words) => ({
      before: "/Span << /MCID 0 >> BDC",
      after: "EMC",
      element: `/ActualText ${words} /Alt ${words} /E ${words}`,
    }),
  };

  const pageOf = (
    sign: string,
    draw: string,
    { before, after, list = "", element = "" }: Marking,
  ) => {
    const bytes = pdfObjects([
      "<< /Type /Catalog /Pages 2 0 R /MarkInfo << /Marked true >> /StructTreeRoot 10 0 R >>",
      "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /StructParents 0 /Contents 4 0 R /Resources << /Font << /F 5 0 R /T 6 0 R /M 8 0 R >> /Properties << /P << ${list} >> >> >> >>`,
      pdfStream(
        `BT /F 12 Tf 20 150 Td (Visible) Tj ET ${before} BT 100 100 Td ${draw} ET ${after}`,
      ),
      "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
      "<< /Type /Font /Subtype /Type3 /FontBBox [0 0 1000 1000] /FontMatrix [0.001 0 0 0.001 0 0] /CharProcs << /zz1 7 0 R >> /Encoding << /Type /Encoding /Differences [1 /zz1] >> /FirstChar 1 /LastChar 1 /Widths [1000] >>",
      pdfStream(sign),
      "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding /ToUnicode 9 0 R >>",
      pdfStream(
        `/CIDInit /ProcSet findresource begin begincmap 1 begincodespacerange <00> <FF> endcodespacerange 2 beginbfchar <58> <${utf16(ARABIC)}> <59> <${utf16(LIGATURE)}> endbfchar endcmap end`,
      ),
      "<< /Type /StructTreeRoot /K 11 0 R /ParentTree << /Nums [0 [11 0 R]] >> >>",
      `<< /Type /StructElem /S /Span /P 10 0 R /Pg 3 0 R /K 0 ${element} >>`,
    ]);
    using document = new PdfDocument(bytes);
    using page = document.styledPage(0);
    return {
      styled: page.text,
      glyphs: Array.from(page.glyphs),
      quads: Array.from(page.quads),
      withheld: page.withheld.map(({ text }) => text),
      text: document.text(0),
      search: document.searchPage(0).text,
      lines: document.lines(0).map(({ text }) => text),
    };
  };

  for (const [name, { sign, draw, text }] of Object.entries(DRAWN)) {
    test.each(Object.entries(WAYS))(`${name}, marked %s`, (_, mark) => {
      const plain = pageOf(sign, draw, { before: "", after: "" });
      expect(plain.styled).toBe(`Visible${text}`);
      for (const property of PROPERTIES) {
        const marked = pageOf(sign, draw, mark(`<FEFF${utf16(property)}>`));
        expect({ property, ...marked }).toEqual({ property, ...plain });
      }
    });

    test.each(Object.entries(WAYS))(
      `${name}, clipped, marked %s`,
      (_, mark) => {
        const clip = { before: "q 0 0 10 10 re W n", after: "Q" };
        const plain = pageOf(sign, draw, clip);
        expect(plain.styled).toBe("Visible");
        expect(plain.withheld.join("")).toBe(text);
        for (const property of PROPERTIES) {
          const { before, after, ...rest } = mark(`<FEFF${utf16(property)}>`);
          const marked = pageOf(sign, draw, {
            ...rest,
            before: `${clip.before} ${before}`,
            after: `${after} ${clip.after}`,
          });
          expect({ property, ...marked }).toEqual({ property, ...plain });
        }
      },
    );
  }
});
