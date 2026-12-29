import { toMarkdownBytes } from "@firecrawl/anydoc";
import { describe, expect, test } from "bun:test";

import {
  PdfFixture,
  pdfObjects,
  pdfStream,
} from "@stll/pdf-engine/test-fixture";

import { openDarklineDocument } from "@/api/lib/files/darkline-document";
import {
  scanVisiblePdf,
  visiblePdfCopy,
} from "@/api/lib/files/pdf-visible-text";

type Page = ReturnType<PdfFixture["addPage"]>;

const CLAUSE = "Liability cap ten million";
const SHOWN = "The seller shall deliver the shares on the closing date.";
const SHOWN_NEXT = "All bills are still payable by the buyer.";
const OTHER_PAGE = "Governing law is stated in the schedule to this agreement.";
const BOX = "60 480 300 40 re f";

const draw = (page: Page, before: string, after = "") => {
  page.operators(
    `q ${before} BT /Helvetica 11 Tf 72 500 Td (${CLAUSE}) Tj ET ${after} Q`,
  );
};

const fixture = (add: (page: Page) => void, rotation: number) => {
  const pdf = new PdfFixture();
  const page = pdf.addPage();
  page.setRotation(rotation);
  page.drawText(SHOWN, { x: 72, y: 700, size: 11 });
  page.drawText(SHOWN_NEXT, { x: 72, y: 684, size: 11 });
  add(page);
  pdf.addPage().drawText(OTHER_PAGE, { x: 72, y: 700, size: 11 });
  return pdf.bytes();
};

const HIDDEN: Record<string, (page: Page) => void> = {
  "white on white": (page) => draw(page, "1 g"),
  "almost white": (page) => draw(page, "0.99 g"),
  "invisible drawing mode": (page) => draw(page, "3 Tr"),
  "under a white box": (page) => draw(page, "0 g", `1 g ${BOX}`),
  "under a black box": (page) => draw(page, "0 g", `0 g ${BOX}`),
  "black on black": (page) => draw(page, `0 g ${BOX}`),
  "clipped away": (page) => draw(page, "0 0 10 10 re W n 0 g"),
  "too small": (page) => page.drawText(CLAUSE, { x: 72, y: 500, size: 0.5 }),
  "outside the page": (page) =>
    page.drawText(CLAUSE, { x: 72, y: -200, size: 11 }),
};

const VISIBLE: Record<string, (page: Page) => void> = {
  "plain text": (page) => draw(page, "0 g"),
  "light grey": (page) => draw(page, "0.8 g"),
  "white on a dark box": (page) => draw(page, `0 g ${BOX} 1 g`),
  "small print": (page) => page.drawText(CLAUSE, { x: 72, y: 500, size: 5 }),
};

const markdown = async (bytes: Uint8Array) =>
  await toMarkdownBytes(Buffer.from(bytes));

describe("text a PDF page does not show", () => {
  for (const [name, add] of Object.entries(HIDDEN)) {
    for (const rotation of [0, 90]) {
      test(`${name}, turned ${rotation}`, async () => {
        const source = fixture(add, rotation);
        // The premise: a reader that does not check the pages does read it.
        expect(await markdown(source)).toContain("Liability");

        const scan = (await scanVisiblePdf(source)).unwrap();
        expect(scan.hidden.map(({ text }) => text)).toEqual([CLAUSE]);
        expect(scan.hidden.at(0)?.pageNumber).toBe(1);

        expect(scan.texts).toEqual([`${SHOWN}\n${SHOWN_NEXT}`, OTHER_PAGE]);

        const copy = (await visiblePdfCopy(source, scan)).unwrap();
        const document = (await openDarklineDocument(copy)).unwrap();
        expect(document.pageCount).toBe(2);
        expect(document.text(0).unwrap().trim().split(/\n+/u)).toEqual([
          SHOWN,
          SHOWN_NEXT,
        ]);
        expect(document.text(1).unwrap().trim()).toBe(OTHER_PAGE);
        document.close();
        // Upright text keeps its place, so the copy itself hides nothing.
        if (rotation === 0) {
          expect((await scanVisiblePdf(copy)).unwrap().hidden).toEqual([]);
        }
      });
    }
  }
});

describe("text a PDF page shows", () => {
  for (const [name, add] of Object.entries(VISIBLE)) {
    for (const rotation of [0, 90]) {
      test(`${name}, turned ${rotation}`, async () => {
        const source = fixture(add, rotation);
        const scan = (await scanVisiblePdf(source)).unwrap();
        expect(scan.hidden).toEqual([]);
        expect((await visiblePdfCopy(source, scan)).unwrap()).toBe(source);
      });
    }
  }
});

test("a signed PDF can be copied for a model without its hidden text", async () => {
  const file = Bun.file(
    new URL("../../tests/fixtures/signed/certify-0.pdf", import.meta.url),
  );
  const source = new Uint8Array(await file.arrayBuffer());
  const page = {
    hidden: [],
    visible: [{ text: SHOWN, box: { x: 72, y: 72, width: 300, height: 12 } }],
    isPicture: false,
    pointWidth: 595,
    pointHeight: 842,
  };
  const copy = (
    await visiblePdfCopy(source, {
      hidden: [],
      pageCount: 1,
      pages: new Map([[0, page]]),
      texts: [SHOWN],
      unreadPages: [],
    })
  ).unwrap();
  const document = (await openDarklineDocument(copy)).unwrap();
  expect(document.text(0).unwrap().trim()).toBe(SHOWN);
  document.close();
});

const lineOf = (operators: string) =>
  fixture(
    (page) => page.operators(`BT /Helvetica 11 Tf 72 500 Td ${operators} ET`),
    0,
  );

test("a short hidden word inside a visible line is taken out of it", async () => {
  const source = lineOf("(The cap is) Tj 1 g ( NOT) Tj 0 g ( binding) Tj");
  const scan = (await scanVisiblePdf(source)).unwrap();
  expect(scan.hidden.map(({ text }) => text)).toEqual(["NOT"]);
  expect(scan.texts.at(0)).toBe(`${SHOWN}\n${SHOWN_NEXT}\nThe cap is binding`);
});

test("hidden text broken up by visible specks is still found", async () => {
  const pieces = Array.from("ignore this", (value) =>
    value === " " ? "( ) Tj" : `1 g (${value}) Tj 0 g (.) Tj`,
  );
  const scan = (await scanVisiblePdf(lineOf(pieces.join(" ")))).unwrap();
  expect(scan.hidden.map(({ text }) => text)).toEqual(["ignore this"]);
});

test("coloured text of its background's brightness counts as shown", async () => {
  const source = fixture((page) => draw(page, `0.92 g ${BOX} 1 1 0 rg`), 0);
  expect((await scanVisiblePdf(source)).unwrap().hidden).toEqual([]);
});

test("a page stacked with page-sized letters is refused, not called clean", async () => {
  const source = fixture(
    (page) =>
      page.operators(
        `1 g BT /Helvetica 900 Tf ${"1 0 0 1 0 100 Tm (M) Tj ".repeat(5000)} ET`,
      ),
    0,
  );
  const scan = await scanVisiblePdf(source);
  expect(scan.isErr() && scan.error.code).toBe("too_complex");
});

test("a heading in large letters is read in full", async () => {
  const source = fixture(
    (page) => page.drawText("Agreement", { x: 72, y: 500, size: 80 }),
    0,
  );
  expect((await scanVisiblePdf(source)).unwrap().hidden).toEqual([]);
});

test("invisible text over visible words is found", async () => {
  const source = fixture(
    (page) =>
      page.operators(`3 Tr BT /Helvetica 11 Tf 72 700 Td (${CLAUSE}) Tj ET`),
    0,
  );
  const scan = (await scanVisiblePdf(source)).unwrap();
  expect(scan.hidden.map(({ text }) => text).join("")).toContain("Liability");
  expect(scan.texts.at(0)).toContain("The seller");
});

test("text of a layer that is off is found", async () => {
  const line = (text: string, y: number) =>
    `BT /F 11 Tf 72 ${y} Td (${text}) Tj ET`;
  const source = pdfObjects([
    "<< /Type /Catalog /Pages 2 0 R /OCProperties << /OCGs [6 0 R] /D << /OFF [6 0 R] /Order [6 0 R] >> >> >>",
    "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F 4 0 R >> /Properties << /L 6 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    pdfStream(
      `${line(SHOWN, 700)}\n/OC /L BDC ${line(CLAUSE, 500)} EMC\n${line(SHOWN_NEXT, 684)}`,
    ),
    "<< /Type /OCG /Name (Notes) >>",
  ]);
  expect(await markdown(source)).toContain("Liability");
  const scan = (await scanVisiblePdf(source)).unwrap();
  expect(scan.hidden).toMatchObject([{ text: CLAUSE, reason: "layerOff" }]);
  expect(scan.texts).toEqual([`${SHOWN}\n${SHOWN_NEXT}`]);
});

const layered = (rule: string) => {
  const line = (text: string, y: number) =>
    `BT /F 11 Tf 72 ${y} Td (${text}) Tj ET`;
  return pdfObjects([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F 4 0 R >> /Properties << /L 7 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    pdfStream(`${line(SHOWN, 700)}\n/OC /L BDC ${line(CLAUSE, 500)} EMC`),
    "<< /Type /OCG /Name (Notes) >>",
    `<< /Type /OCMD /OCGs [6 0 R] ${rule} >>`,
  ]);
};

// The layer itself is on in each of these; the rule hides the text.
test.each(["/P /AllOff", "/P /AnyOff", "/VE [/Not 6 0 R]"])(
  "text a rule hides while its layer is on is found: %s",
  async (rule) => {
    const scan = (await scanVisiblePdf(layered(rule))).unwrap();
    expect(scan.hidden).toMatchObject([{ text: CLAUSE, reason: "layerOff" }]);
  },
);

test("text a rule shows while its layer is on is not hidden", async () => {
  const scan = (await scanVisiblePdf(layered("/P /AnyOn"))).unwrap();
  expect(scan.hidden).toEqual([]);
});

test("a hidden ligature is spelled out, not taken for shown", async () => {
  // Octal 256 is the single glyph for "fi" in the font's own encoding.
  const line = (commands: string, y: number) =>
    `BT /F 11 Tf ${commands} 72 ${y} Td (\\256nal \\256ne) Tj ET`;
  const source = pdfObjects([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /StandardEncoding >>",
    pdfStream(`${line("0 g", 700)}\n${line("1 g", 500)}`),
  ]);
  const scan = (await scanVisiblePdf(source)).unwrap();
  expect(scan.hidden.map(({ text }) => text)).toEqual(["final fine"]);
  expect(scan.texts).toEqual(["final fine"]);
});

test("a replaced word and the one painted over it are not mixed up", async () => {
  const source = fixture(
    (page) =>
      page.operators(
        "0 g BT /Helvetica 12 Tf 72 500 Td (SECRET) Tj ET 1 g 60 490 200 30 re f 0 g BT /Helvetica 12 Tf 72 500 Td (SAFE) Tj ET",
      ),
    0,
  );
  const scan = (await scanVisiblePdf(source)).unwrap();
  expect(scan.hidden).toMatchObject([{ text: "SECRET", reason: "covered" }]);
  expect(scan.texts.at(0)).toBe(`${SHOWN}\n${SHOWN_NEXT}\nSAFE`);
});

test("a page stacked with many small letters is refused too", async () => {
  const source = fixture(
    (page) =>
      page.operators(
        `1 g BT /Helvetica 30 Tf ${"1 0 0 1 72 400 Tm (MMMMMMMM) Tj ".repeat(5000)} ET`,
      ),
    0,
  );
  const scan = await scanVisiblePdf(source);
  expect(scan.isErr() && scan.error.code).toBe("too_complex");
});

test("a hidden glyph that stands for a space and a word is hidden", async () => {
  const font = (toUnicode: string) =>
    `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding ${toUnicode} >>`;
  const source = pdfObjects([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F 4 0 R /G 5 0 R >> >> /Contents 6 0 R >>",
    font(""),
    font("/ToUnicode 7 0 R"),
    pdfStream(
      `BT /F 11 Tf 72 700 Td (${SHOWN}) Tj ET 1 g BT /G 11 Tf 72 500 Td (X) Tj ET`,
    ),
    // The letter X reads as " secret".
    pdfStream(
      "/CIDInit /ProcSet findresource begin begincmap 1 begincodespacerange <00> <FF> endcodespacerange 1 beginbfchar <58> <0020007300650063007200650074> endbfchar endcmap end",
    ),
  ]);
  const scan = (await scanVisiblePdf(source)).unwrap();
  expect(scan.hidden.map(({ text }) => text)).toEqual(["secret"]);
  expect(scan.texts).toEqual([SHOWN]);
});

describe("a glyph that stands for a whole word", () => {
  // The letter X reads as the word.
  const wordGlyph = (word: string, commands: (glyph: string) => string) => {
    const font = (toUnicode: string) =>
      `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding ${toUnicode} >>`;
    const unicode = Buffer.from(word, "utf16le").swap16().toString("hex");
    return pdfObjects([
      "<< /Type /Catalog /Pages 2 0 R /OCProperties << /OCGs [8 0 R] /D << /OFF [8 0 R] /Order [8 0 R] >> >> >>",
      "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F 4 0 R /G 5 0 R >> /Properties << /L 8 0 R >> >> /Contents 6 0 R >>",
      font(""),
      font("/ToUnicode 7 0 R"),
      pdfStream(
        `BT /F 11 Tf 72 700 Td (${SHOWN}) Tj ET ${commands("BT /G 11 Tf 72 500 Td (X) Tj ET")}`,
      ),
      pdfStream(
        `/CIDInit /ProcSet findresource begin begincmap 1 begincodespacerange <00> <FF> endcodespacerange 1 beginbfchar <58> <${unicode}> endbfchar endcmap end`,
      ),
      "<< /Type /OCG /Name (Notes) >>",
    ]);
  };
  const HIDE = {
    clipped: (glyph: string) => `q 0 0 10 10 re W n ${glyph} Q`,
    layerOff: (glyph: string) => `/OC /L BDC ${glyph} EMC`,
  };

  for (const word of ["secret", "SECRET", "CLAUSE-12", "\ufb01nal"]) {
    for (const [reason, hide] of Object.entries(HIDE)) {
      test(`${word} is held back: ${reason}`, async () => {
        const document = (
          await openDarklineDocument(wordGlyph(word, hide))
        ).unwrap();
        const held: string[] = [];
        document
          .glyphGroups(0, (glyph) => {
            if (glyph.state !== "shown") {
              held.push(`${glyph.state} ${glyph.text}`);
            }
            return null;
          })
          .unwrap();
        document.close();
        expect(held).toEqual([`${reason} ${word}`]);
      });
    }
  }
});

test("a longer document than asked for is refused", async () => {
  const source = fixture(() => undefined, 0);
  const scan = await scanVisiblePdf(source, { maxPages: 1 });
  expect(scan.isErr() && scan.error.code).toBe("too_complex");
});

describe("the other pages of a document that hides text", () => {
  const GREY_PIXEL =
    "<< /Type /XObject /Subtype /Image /ColorSpace /DeviceGray /Width 1 /Height 1 /BitsPerComponent 8 /Length 1 >>\nstream\nx\nendstream";

  const scanWith = async (add: (page: Page) => void) => {
    const document = new PdfFixture();
    const first = document.addPage();
    first.drawText(SHOWN, { x: 72, y: 700, size: 12 });
    first.operators(`BT 1 g /Helvetica 12 Tf 72 500 Td (${CLAUSE}) Tj ET`);
    add(document.addPage());
    return (await scanVisiblePdf(document.bytes())).unwrap();
  };

  test("a logo alone asks for its text", async () => {
    const scan = await scanWith((page) =>
      page.drawImage(GREY_PIXEL, { x: 72, y: 700, width: 80, height: 40 }),
    );
    expect(scan.unreadPages).toEqual([2]);
  });

  test("a picture over the page is a scan", async () => {
    const scan = await scanWith((page) =>
      page.drawImage(GREY_PIXEL, { x: 0, y: 0, width: 595, height: 842 }),
    );
    expect(scan.unreadPages).toEqual([2]);
  });

  test("a lone tiny mark stays in the text of its page", async () => {
    const scan = await scanWith((page) => {
      page.drawText("Price", { x: 72, y: 700, size: 12 });
      page.drawText("7", { x: 72, y: 600, size: 1 });
    });
    expect(Array.from(scan.pages.keys())).toEqual([0]);
    expect(scan.texts.at(1)).toContain("7");
  });
});
