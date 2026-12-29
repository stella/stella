import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import { PdfFixture } from "@stll/pdf-engine/test-fixture";

import { openDarklineDocument } from "@/api/lib/files/darkline-document";
import { ModelPdf, readVisiblePdf } from "@/api/lib/files/visible-pdf";

const HIDDEN = "Liability cap ten million";

const contract = ({ hides }: { hides: boolean }) => {
  const fixture = new PdfFixture();
  fixture.addPage().drawText("First page", { x: 72, y: 700, size: 12 });
  const second = fixture.addPage();
  second.drawText("Second page", { x: 72, y: 700, size: 12 });
  if (hides) {
    second.operators(`BT 1 g /Helvetica 12 Tf 72 600 Td (${HIDDEN}) Tj ET`);
  }
  return fixture.bytes();
};

const textOf = async (bytes: Uint8Array) => {
  const document = (await openDarklineDocument(bytes)).unwrap();
  try {
    return Array.from({ length: document.pageCount }, (_, index) =>
      document.text(index).unwrap(),
    );
  } finally {
    document.close();
  }
};

describe("the PDF worker's visible operation", () => {
  test("reports hidden text and the text its page shows", async () => {
    const report = (await readVisiblePdf(contract({ hides: true }))).unwrap();
    expect(report).toMatchObject({
      status: "read",
      pageCount: 2,
      hidden: [{ pageNumber: 2, text: HIDDEN, reason: "noContrast" }],
      hiddenTotal: 1,
      shown: {
        pages: ["First page", "Second page"],
        hidingPages: [2],
        unreadPages: [],
      },
    });
  });

  test("gives a model a copy without the hidden text", async () => {
    const source = contract({ hides: true });
    expect((await textOf(source)).join("\n")).toContain(HIDDEN);
    const { bytes } = (await ModelPdf.read(source)).unwrap();
    const pages = await textOf(bytes);
    expect(pages).toHaveLength(2);
    expect(pages.join("\n")).toContain("Second page");
    expect(pages.join("\n")).not.toContain("Liability");
  });

  test("gives a model the source itself when nothing is hidden", async () => {
    const source = contract({ hides: false });
    const { bytes } = (await ModelPdf.read(source)).unwrap();
    expect(bytes).toEqual(source);
  });

  test("names why a file could not be checked", async () => {
    const report = await readVisiblePdf(new TextEncoder().encode("not a PDF"));
    expect(report.unwrap()).toEqual({
      status: "refused",
      reason: "unreadable",
    });
  });

  test("a model gets no file whose check did not finish", async () => {
    const read = await ModelPdf.read(contract({ hides: false }), {
      timeoutMs: 1, // timeout under test
    });
    expect(read.isErr() && read.error._tag).toBe("PdfNotCheckedError");
  });

  test("a model gets no file the check cannot read", async () => {
    const read = await ModelPdf.read(new TextEncoder().encode("not a PDF"));
    expect(read.isErr() && read.error._tag).toBe("PdfNotCheckedError");
  });

  test("a page that cannot be compared goes as a picture, the others as they are", async () => {
    const fixture = new PdfFixture();
    fixture.addPage().drawText("First page", { x: 72, y: 700, size: 12 });
    fixture
      .addPage()
      .operators(
        `1 g BT /Helvetica 900 Tf ${"1 0 0 1 0 100 Tm (M) Tj ".repeat(5000)} ET`,
      );
    const source = fixture.bytes();
    expect((await readVisiblePdf(source)).unwrap()).toEqual({
      status: "refused",
      reason: "too_complex",
    });
    const { bytes } = (await ModelPdf.read(source)).unwrap();
    expect(await textOf(bytes)).toEqual(["First page", ""]);
    const document = (await openDarklineDocument(bytes)).unwrap();
    try {
      const pictures = [0, 1].map(
        (index) => document.glyphGroups(index, () => null).unwrap().isPicture,
      );
      expect(pictures).toEqual([false, true]);
    } finally {
      document.close();
    }
  });

  test("a very long hidden text is listed in part and left out in full", async () => {
    const fixture = new PdfFixture();
    const line = `(${"hidden words ".repeat(20)}) Tj 0 -3 Td `;
    for (let page = 0; page < 4; page += 1) {
      const added = fixture.addPage();
      added.drawText("Shown", { x: 72, y: 800, size: 12 });
      added.operators(
        `BT 1 g /Helvetica 3 Tf 10 780 Td ${line.repeat(240)} ET`,
      );
    }
    const source = fixture.bytes();
    const report = (await readVisiblePdf(source)).unwrap();
    if (report.status !== "read") {
      panic("The check must read the file");
    }
    const listed = report.hidden.reduce(
      (sum, { text }) => sum + text.length,
      0,
    );
    expect(listed).toBe(200_000);
    expect(report.hiddenTotal).toBeGreaterThan(report.hidden.length);
    expect(report.shown?.pages).toEqual(["Shown", "Shown", "Shown", "Shown"]);

    const { bytes } = (await ModelPdf.read(source)).unwrap();
    expect((await textOf(bytes)).join("\n")).not.toContain("hidden");
  });

  test("small type and words that touch are text the page shows", async () => {
    const fixture = new PdfFixture();
    const page = fixture.addPage();
    for (const [index, size] of [3, 3.5, 4, 5].entries()) {
      const y = 700.4 - index * 20;
      page.drawText("illicit filing, line 1111", { x: 72.3, y, size });
    }
    page.drawText("Reasoning", {
      x: 72,
      y: 500,
      size: 12,
      font: "Helvetica-Bold",
    });
    page.drawText("ruling", { x: 129, y: 500, size: 12 });
    const report = (await readVisiblePdf(fixture.bytes())).unwrap();
    expect(report).toMatchObject({
      status: "read",
      hidden: [],
      hiddenTotal: 0,
    });
  });

  test("a withdrawn request gets no PDF", async () => {
    const read = await ModelPdf.read(contract({ hides: true }), {
      signal: AbortSignal.abort(),
    });
    expect(read.isErr() && read.error._tag).toBe("ModelPdfCancelledError");
  });
});
