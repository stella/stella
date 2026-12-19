import { PDF } from "@libpdf/core";
import { expect, test } from "bun:test";

import { openCitationPdf } from "@/api/lib/files/darkline-page-editor";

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
