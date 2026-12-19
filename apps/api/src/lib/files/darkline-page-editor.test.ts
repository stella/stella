import { PDF } from "@libpdf/core";
import { expect, test } from "bun:test";

import { openDarklineDocument } from "@/api/lib/files/darkline-document";
import {
  labelPdfForModel,
  openCitationPdf,
} from "@/api/lib/files/darkline-page-editor";

test("citation exports isolate one page and keep its displayed dimensions", async () => {
  const document = PDF.create();
  const first = document.addPage({ width: 200, height: 300 });
  first.drawText("first", { x: 20, y: 120, size: 12 });
  const second = document.addPage({ width: 400, height: 600 });
  second.drawText("second", { x: 20, y: 120, size: 12 });
  second.setRotation(90);
  using source = await openCitationPdf(await document.save());
  const page = source.extractPage(2);
  expect(page.width).toBe(600);
  expect(page.height).toBe(400);
  const output = await PDF.load(page.pdfData);
  expect(output.getPageCount()).toBe(1);
  expect(output.getPage(0)?.rotation).toBe(90);
  expect(output.getPage(0)?.extractText().text.trim()).toBe("second");
  expect(source.extractPage(1).width).toBe(200);
  expect(() => source.extractPage(3)).toThrow("invalid_page");
});

test("model labels appear in all four corners on rotated pages", async () => {
  const document = PDF.create();
  for (const rotation of [0, 90, 180, 270] as const) {
    const page = document.addPage({ width: 400, height: 600 });
    page.setRotation(rotation);
  }
  const bytes = await document.save();
  const original = bytes.slice();
  const labeled = await labelPdfForModel(
    bytes,
    (index) => `F1-000${index + 1}`,
  );
  expect(bytes).toEqual(original);
  expect(labeled.pageCount).toBe(4);
  const pdf = await PDF.load(labeled.content);
  const rendered = (await openDarklineDocument(labeled.content)).unwrap();
  try {
    for (const [index, page] of pdf.getPages().entries()) {
      expect(page.rotation).toBe(index * 90);
      expect(page.extractText().text.split(`F1-000${index + 1}`)).toHaveLength(
        5,
      );
      const { width, height } = page;
      const { rgba } = rendered.renderPage({ index, width, height }).unwrap();
      for (const x of [1, width - 2]) {
        for (const y of [1, height - 2]) {
          const pixel = (y * width + x) * 4;
          expect([...rgba.slice(pixel, pixel + 4)]).toEqual([0, 0, 0, 255]);
        }
      }
    }
  } finally {
    rendered.close();
  }
});
