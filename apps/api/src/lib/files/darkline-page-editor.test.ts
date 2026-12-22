import { expect, test } from "bun:test";

import { PdfFixture } from "@stll/pdf-engine/test-fixture";

import { openDarklineDocument } from "@/api/lib/files/darkline-document";
import {
  blankPagePdf,
  labelPdfForModel,
  openCitationPdf,
} from "@/api/lib/files/darkline-page-editor";
import { inspectPdfPages } from "@/api/tests/helpers/pdf-pages";

test("citation exports isolate one page and keep its displayed dimensions", async () => {
  const document = new PdfFixture();
  const first = document.addPage({ width: 200, height: 300 });
  first.drawText("first", { x: 20, y: 120, size: 12 });
  const second = document.addPage({ width: 400, height: 600 });
  second.drawText("second", { x: 20, y: 120, size: 12 });
  second.setRotation(90);
  using source = await openCitationPdf(document.bytes());
  const page = source.extractPage(2);
  expect(page.width).toBe(600);
  expect(page.height).toBe(400);
  const output = await inspectPdfPages(page.pdfData);
  expect(output.length).toBe(1);
  expect(output.at(0)).toMatchObject({ width: 600, height: 400 });
  expect(Buffer.from(page.pdfData).toString("latin1")).toMatch(
    /\/Rotate\s+90\b/u,
  );
  expect(output.at(0)?.text.trim()).toBe("second");
  expect(source.extractPage(1).width).toBe(200);
  expect(() => source.extractPage(3)).toThrow("invalid_page");
});

test("model labels appear in all four corners on rotated pages", async () => {
  const document = new PdfFixture();
  for (const rotation of [0, 90, 180, 270] as const) {
    const page = document.addPage({ width: 400, height: 600 });
    page.setRotation(rotation);
  }
  const bytes = document.bytes();
  const original = bytes.slice();
  const labeled = await labelPdfForModel(
    bytes,
    (index) => `F1-000${index + 1}`,
  );
  expect(bytes).toEqual(original);
  expect(labeled.pageCount).toBe(4);
  const pdf = await inspectPdfPages(labeled.content);
  const rendered = (await openDarklineDocument(labeled.content)).unwrap();
  try {
    for (const [index, page] of pdf.entries()) {
      expect(page.width).toBe(index % 2 === 0 ? 400 : 600);
      expect(page.height).toBe(index % 2 === 0 ? 600 : 400);
      const label = `F1-000${index + 1}`;
      const text = rendered.text(index).unwrap();
      // Check the reading order used by the workflow, including vertical
      // source text on pages rotated a quarter turn.
      expect(text.split(label)).toHaveLength(5);
      const { width, height } = page;
      const { rgba } = rendered.renderPage({ index, width, height }).unwrap();
      for (const x of [1, width - 2]) {
        for (const y of [1, height - 2]) {
          const pixel = (y * width + x) * 4;
          expect([...rgba.slice(pixel, pixel + 4)]).toEqual([0, 0, 0, 255]);
          // White lettering inside each black rectangle.
          const left = x === 1 ? 4 : width - 36;
          const top = y === 1 ? 4 : height - 14;
          let ink = 0;
          for (let row = top; row < top + 10; row += 1) {
            for (let col = left; col < left + 31; col += 1) {
              if ((rgba[(row * width + col) * 4] ?? 0) > 128) {
                ink += 1;
              }
            }
          }
          expect(ink).toBeGreaterThan(20);
          expect(ink).toBeLessThan(200);
        }
      }
    }
  } finally {
    rendered.close();
  }
});

test("worker samples start blank and carry readable model labels", async () => {
  const bytes = await blankPagePdf(600, 800);
  const page = (await inspectPdfPages(bytes)).at(0);
  expect(page?.width).toBe(600);
  expect(page?.height).toBe(800);
  expect(page?.text.trim()).toBe("");
  const sample = await labelPdfForModel(bytes, () => "NativePdfProbe");
  const document = (await openDarklineDocument(sample.content)).unwrap();
  try {
    expect(document.text(0).unwrap().split("NativePdfProbe")).toHaveLength(5);
  } finally {
    document.close();
  }
});
