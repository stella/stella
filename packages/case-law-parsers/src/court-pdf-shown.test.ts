import { afterEach, describe, expect, test } from "bun:test";

import { registerCourtPdfObserver } from "@stll/case-law-parsers/court-pdf-report";
import type { CourtPdfReport } from "@stll/case-law-parsers/court-pdf-report";
import {
  readPdfTextPages,
  UnreadableCourtPdfError,
} from "@stll/case-law-parsers/court-pdf-text";
import { PdfFixture, pdfStream } from "@stll/pdf-engine/test-fixture";

type Page = ReturnType<PdfFixture["addPage"]>;

const reports: CourtPdfReport[] = [];
registerCourtPdfObserver((report) => {
  reports.push(report);
});
afterEach(() => {
  reports.length = 0;
});

const pdfOf = (draw: (page: Page) => void) => {
  const fixture = new PdfFixture();
  draw(fixture.addPage());
  return fixture.bytes();
};

const readPage = async (draw: (page: Page) => void) => {
  const [page] = await readPdfTextPages(pdfOf(draw));
  return page?.text ?? "";
};

const refusal = async (draw: (page: Page) => void) => {
  const failure = await readPdfTextPages(pdfOf(draw)).then(
    () => undefined,
    (error: unknown) => error,
  );
  return failure instanceof Error ? failure.cause : undefined;
};

const letters = (text: string) => text.replaceAll(/[^\p{L}\p{N}]/gu, "");

/** A grey picture whose neighbouring pixels differ, as a photograph's do. */
const picture = (width: number, height: number) => {
  let body = "";
  for (let at = 0; at < width * height; at += 1) {
    body += String.fromCodePoint((at * at * 37 + at * 11) % 256);
  }
  return pdfStream(
    body,
    `/Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceGray /BitsPerComponent 8`,
  );
};

const roundedBar = (
  left: number,
  bottom: number,
  width: number,
  height: number,
) => {
  const right = left + width;
  const top = bottom + height;
  const r = height / 2;
  return `0 g ${left + r} ${bottom} m ${right - r} ${bottom} l ${right} ${bottom} ${right} ${top} ${right - r} ${top} c ${left + r} ${top} l ${left} ${top} ${left} ${bottom} ${left + r} ${bottom} c f`;
};

describe("the text of a page follows what the page shows", () => {
  test("seven lines, one of them on the page", async () => {
    // Each line has its own letter, so a letter in the text names its line.
    const text = await readPage((page) => {
      const line = (letter: string) =>
        new PdfFixture().encode(letter.repeat(12));
      page.operators(
        [
          `BT /Helvetica 12 Tf 72 700 Td ${line("a")} Tj ET`,
          `BT /Helvetica 12 Tf 72 650 Td ${line("b")} Tj ET 0 g 70 645 120 16 re f`,
          `1 g BT /Helvetica 12 Tf 72 600 Td ${line("c")} Tj ET 0 g`,
          `0 g 70 545 120 16 re f BT /Helvetica 12 Tf 72 550 Td ${line("d")} Tj ET`,
          `BT /Helvetica 12 Tf 72 900 Td ${line("e")} Tj ET`,
          `q 300 300 20 20 re W n BT /Helvetica 12 Tf 72 500 Td ${line("f")} Tj ET Q`,
          `BT 3 Tr /Helvetica 12 Tf 72 450 Td ${line("g")} Tj 0 Tr ET`,
        ].join("\n"),
      );
    });
    expect(letters(text)).toBe("a".repeat(12));
    expect(reports.map(({ pages }) => pages)).toEqual([
      [{ page: 1, absent: 72, unsure: 0 }],
    ]);
  });

  test("a rounded shape lower than the letter box, over a word", async () => {
    const text = await readPage((page) => {
      page.drawText("Signed by", { x: 72, y: 700, size: 10 });
      page.drawText("Quillfeather", { x: 122, y: 700, size: 10 });
      page.operators(roundedBar(119, 699, 66, 9));
      page.drawText("on Monday", { x: 200, y: 700, size: 10 });
    });
    expect(text).toMatch(/^Signed by\s+on Monday$/u);
    expect(reports[0]?.pages).toEqual([{ page: 1, absent: 12, unsure: 0 }]);
  });

  test("a shape set in strips over a word", async () => {
    const text = await readPage((page) => {
      page.drawText("Before", { x: 72, y: 700, size: 12 });
      page.drawText("Quillfeather", { x: 122, y: 700, size: 12 });
      for (let x = 119; x < 200; x += 7) {
        page.drawRectangle({ x, y: 696, width: 7.2, height: 14 });
      }
    });
    expect(text.trim()).toBe("Before");
  });

  test("a light shape on a scan, under its text layer, is refused", async () => {
    for (const gray of [1, 0.8]) {
      const error = await refusal((page) => {
        page.drawImage(picture(300, 420), {
          x: 0,
          y: 0,
          width: 595,
          height: 842,
        });
        page.drawRectangle({ x: 118, y: 694, width: 90, height: 18, gray });
        page.operators("3 Tr");
        page.drawText("Quillfeather", { x: 122, y: 700, size: 12 });
        page.operators("0 Tr");
      });
      expect(error).toBeInstanceOf(UnreadableCourtPdfError);
    }
  });

  test("a white shape over most of each letter is refused", async () => {
    const error = await refusal((page) => {
      for (const [at, char] of Array.from("HMHMHM").entries()) {
        const x = 122 + at * 30;
        page.drawText(char, { x, y: 700, size: 24 });
        page.drawRectangle({
          x: x + 5,
          y: 694,
          width: 22,
          height: 30,
          gray: 1,
        });
      }
    });
    expect(error).toBeInstanceOf(UnreadableCourtPdfError);
  });

  test("a file past the work limit is refused whole, at the same page on every machine", async () => {
    const pagesOf = (count: number) => {
      const fixture = new PdfFixture();
      for (let page = 0; page < count; page += 1) {
        fixture.addPage({ width: 20, height: 20 });
      }
      return fixture.bytes();
    };
    expect(await readPdfTextPages(pagesOf(1500))).toHaveLength(1500);
    const failure = await readPdfTextPages(pagesOf(1501)).then(
      () => undefined,
      (error: unknown) => error,
    );
    const refused = failure instanceof Error ? failure.cause : undefined;
    expect(refused).toBeInstanceOf(UnreadableCourtPdfError);
    expect(refused).toMatchObject({
      cause: "over_work_limit",
      message: "The file is too large to read whole: 1500 of 1501 pages read",
    });
  });

  test("a page that needs more than the work left ends the file there", async () => {
    const fixture = new PdfFixture();
    for (let page = 0; page < 1499; page += 1) {
      fixture.addPage({ width: 20, height: 20 });
    }
    // One million of work is left, and a printed page needs four.
    for (let page = 0; page < 3; page += 1) {
      fixture.addPage().drawText("Reasoning", { x: 72, y: 700, size: 12 });
    }
    const failure = await readPdfTextPages(fixture.bytes()).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure instanceof Error ? failure.cause : undefined).toMatchObject({
      cause: "over_work_limit",
      message: "The file is too large to read whole: 1499 of 1502 pages read",
    });
  });

  test("other work gets its turn between the pages of one file", async () => {
    const fixture = new PdfFixture();
    for (let page = 0; page < 20; page += 1) {
      fixture.addPage().drawText("Reasoning", { x: 72, y: 700, size: 12 });
    }
    const finished: string[] = [];
    const long = readPdfTextPages(fixture.bytes()).then(() =>
      finished.push("twenty pages"),
    );
    const short = readPdfTextPages(pdfOf(() => undefined)).then(() =>
      finished.push("one page"),
    );
    await Promise.all([long, short]);
    expect(finished).toEqual(["one page", "twenty pages"]);
  });

  test("a word with other text set over it is refused", async () => {
    const error = await refusal((page) => {
      page.drawText("Quillfeather", { x: 122, y: 700, size: 12 });
      for (let x = 120; x < 192; x += 1.5) {
        page.drawText("I", { x, y: 699, size: 14 });
      }
    });
    expect(error).toBeInstanceOf(UnreadableCourtPdfError);
  });

  test("a word with letters of its own size and line set over it is refused", async () => {
    const error = await refusal((page) => {
      page.drawText("Quillfeather", { x: 122, y: 700, size: 12 });
      for (let x = 122; x < 185; x += 1.5) {
        page.drawText("I", { x, y: 700, size: 12 });
      }
    });
    expect(error).toBeInstanceOf(UnreadableCourtPdfError);
  });

  test("a bold word printed into the next one keeps both", async () => {
    const text = await readPage((page) => {
      page.drawText("Reasoning", {
        x: 72,
        y: 700,
        size: 12,
        font: "Helvetica-Bold",
      });
      page.drawText("ruling", { x: 129, y: 700, size: 12 });
    });
    expect(letters(text)).toBe("Reasoningruling");
  });

  test("type with strokes thinner than a pixel stays", async () => {
    const printed = "illicit filing, line 1111";
    for (const size of [3, 3.5, 4, 5]) {
      const text = await readPage((page) => {
        page.drawText(printed, { x: 72.3, y: 700.4, size });
      });
      expect(text.trim()).toBe(printed);
    }
  });

  test("undrawn text goes, also where a drawn line stands", async () => {
    const text = await readPage((page) => {
      page.drawText("Printed line", { x: 72, y: 700, size: 12 });
      page.operators("3 Tr");
      page.drawText("Quillfeather", { x: 72, y: 700, size: 12 });
      page.operators("0 Tr");
    });
    expect(text.trim()).toBe("Printed line");
  });

  test("a report and a refusal hold numbers, never words", async () => {
    // No three letters of it stand in the message itself.
    const word = "Quillfjordyk";
    const error = await refusal((page) => {
      page.drawText("Before", { x: 72, y: 700, size: 12 });
      page.drawText(word, { x: 122, y: 700, size: 12 });
      page.drawImage(picture(40, 10), {
        x: 118,
        y: 695,
        width: 90,
        height: 18,
      });
    });
    expect(error).toBeInstanceOf(UnreadableCourtPdfError);
    expect(reports[0]?.pages).toEqual([{ page: 1, absent: 0, unsure: 12 }]);
    const said = `${String(error)} ${JSON.stringify(error)} ${JSON.stringify(
      reports.map(({ pages }) => pages),
    )}`;
    for (let at = 0; at + 3 <= word.length; at += 1) {
      expect(said).not.toContain(word.slice(at, at + 3));
    }
  });

  test("text outside the page box: a line goes, a page of it is refused", async () => {
    const crop = { x: 0, y: 400, width: 595, height: 442 };
    const text = await readPage((page) => {
      page.setCropBox(crop);
      page.drawText("Inside", { x: 72, y: 700, size: 12 });
      page.drawText("Outside", { x: 72, y: 200, size: 12 });
    });
    expect(text.trim()).toBe("Inside");

    const error = await refusal((page) => {
      page.setCropBox(crop);
      page.drawText("Inside", { x: 72, y: 700, size: 12 });
      for (let y = 380; y > 100; y -= 14) {
        page.drawText("A page box set wrong cuts the text", {
          x: 72,
          y,
          size: 12,
        });
      }
    });
    expect(error).toBeInstanceOf(UnreadableCourtPdfError);
  });
});

describe("a page keeps every letter it shows", () => {
  test("a clip without a path hides nothing", async () => {
    const text = await readPage((page) => {
      page.operators("q W n");
      page.drawText("Still here", { x: 72, y: 700, size: 12 });
      page.operators("Q");
    });
    expect(text.trim()).toBe("Still here");
    expect(reports).toEqual([]);
  });

  test("accent marks set apart from their letters", async () => {
    const text = await readPage((page) => {
      page.drawText("dan", { x: 72, y: 700, size: 12 });
      // WinAnsi 0x88 is the spacing circumflex.
      page.operators("BT /Helvetica 12 Tf 94 700 Td <88> Tj ET");
    });
    expect(text).toContain("ˆ");
    expect(reports).toEqual([]);
  });

  test("ruled and tinted cells, underlined and struck text, light type on a dark cell", async () => {
    const text = await readPage((page) => {
      page.drawRectangle({ x: 70, y: 690, width: 200, height: 24, gray: 0.85 });
      page.operators("0 G 1 w 70 690 200 24 re S 170 690 m 170 714 l S");
      page.drawText("Tinted", { x: 76, y: 698, size: 11 });
      page.drawText("illicit", { x: 171, y: 698, size: 11 });
      page.drawText("Underlined", { x: 72, y: 650, size: 11 });
      page.operators("0 G 0.6 w 72 648 m 130 648 l S");
      page.drawText("Struck", { x: 72, y: 620, size: 11 });
      page.operators("0 G 0.8 w 72 623.5 m 106 623.5 l S");
      page.drawRectangle({ x: 70, y: 580, width: 200, height: 20, gray: 0.1 });
      page.operators("1 g");
      page.drawText("Light", { x: 76, y: 586, size: 11 });
      page.operators("0 g");
      page.drawText("Small print", { x: 72, y: 540, size: 5 });
      page.drawText("Turned", { x: 300, y: 400, size: 11, rotate: 90 });
    });
    for (const word of [
      "Tinted",
      "illicit",
      "Underlined",
      "Struck",
      "Light",
      "Small print",
    ]) {
      expect(text).toContain(word);
    }
    expect(letters(text)).toHaveLength(50);
    expect(reports).toEqual([]);
  });

  test("a scan keeps its text layer", async () => {
    const text = await readPage((page) => {
      page.drawImage(picture(300, 420), {
        x: 0,
        y: 0,
        width: 595,
        height: 842,
      });
      page.operators("3 Tr");
      page.drawText("Recognised text", { x: 72, y: 700, size: 12 });
      page.operators("0 Tr");
    });
    expect(text.trim()).toBe("Recognised text");
    expect(reports).toEqual([]);
  });

  test("a scan with a solid dark place under its text layer is refused", async () => {
    const error = await refusal((page) => {
      page.drawImage(picture(300, 420), {
        x: 0,
        y: 0,
        width: 595,
        height: 842,
      });
      page.drawRectangle({ x: 118, y: 694, width: 90, height: 18 });
      page.operators("3 Tr");
      page.drawText("Before", { x: 72, y: 700, size: 12 });
      page.drawText("Quillfeather", { x: 122, y: 700, size: 12 });
      page.operators("0 Tr");
    });
    expect(error).toBeInstanceOf(UnreadableCourtPdfError);
    expect(reports[0]?.pages).toEqual([{ page: 1, absent: 0, unsure: 12 }]);
  });
});
