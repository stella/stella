import { beforeAll, expect, test } from "bun:test";

import init, { PdfDocument } from "@stll/pdf-engine";
import enginePath from "@stll/pdf-engine/darkline.wasm" with { type: "file" };
import { PdfFixture, pdfObjects } from "@stll/pdf-engine/test-fixture";

import { rotationOf, viewportFor } from "./viewer-geometry";

beforeAll(async () => {
  await init({ module_or_path: await Bun.file(enginePath).arrayBuffer() });
});
test.each([0, 90, 180, 270] as const)(
  "maps search and manual masks through a %i degree page",
  (angle) => {
    const source = new PdfFixture();
    const page = source.addPage({ width: 400, height: 160 });
    page.setRotation(angle);
    page.drawText("Delivery", { x: 45, y: 90, size: 24 });
    using doc = new PdfDocument(source.bytes());
    const geo = {
      matrix: doc.transform(0),
      width: doc.width(0),
      height: doc.height(0),
    };
    expect(rotationOf(geo)).toBe(angle);
    expect(doc.canMask(0)).toBe(true);
    const viewport = viewportFor(geo, 2);
    const point = viewport.convertToViewportPoint(45, 90);
    expect(
      viewport.convertToPdfPoint(
        point[0] ?? Number.NaN,
        point[1] ?? Number.NaN,
      ),
    ).toEqual([45, 90]);
    expect(viewportFor(geo, 2, 0).convertToViewportPoint(45, 90)).toEqual([
      90, 140,
    ]);
    const lines = doc.viewLines(0);
    try {
      const line = lines[0];
      if (!line) {
        throw new Error("Missing text");
      }
      expect(line.text).toBe("Delivery");
      const dx = Math.cos(line.angle) * (line.width / 2 - 0.1);
      const dy = Math.sin(line.angle) * (line.width / 2 - 0.1);
      expect(doc.caret(0, line.x - dx, line.y - dy)).toBe(0);
      expect(doc.caret(0, line.x + dx, line.y + dy)).toBe(8);
      const beyond = line.width / 2 + 3;
      expect(
        doc.caret(
          0,
          line.x + Math.cos(line.angle) * beyond,
          line.y + Math.sin(line.angle) * beyond,
        ),
      ).toBe(8);
    } finally {
      for (const line of lines) {
        line.free();
      }
    }
  },
);
test("rejects outlined content when checking a text page for masking", () => {
  const source = new PdfFixture();
  const page = source.addPage({ width: 400, height: 160 });
  page.drawText("Delivery", { x: 45, y: 90, size: 24 });
  page.drawRectangle({ x: 10, y: 15, width: 20, height: 30 });
  using doc = new PdfDocument(source.bytes());
  expect(doc.canMask(0)).toBe(false);
});

test("mask coordinates stay aligned when the export width rounds up", () => {
  const source = new PdfFixture();
  const page = source.addPage({ width: 100.01, height: 1000 });
  page.drawRectangle({ x: 10, y: 10, width: 2, height: 2 });
  using doc = new PdfDocument(source.bytes());
  const pixels = doc.paint(0, 201, 2000, false, 2);
  // A two-point mark ten points above the bottom occupies rows 1976–1979.
  const redAt = (y: number) => pixels[(y * 201 + 21) * 4];
  expect(redAt(1977)).toBe(0);
  expect(redAt(1987)).toBe(255);
});
test.each([true, false])(
  "masking requires every content stream to resolve (complete %p)",
  (complete) => {
    using doc = new PdfDocument(
      pdfObjects([
        "<< /Type /Catalog /Pages 2 0 R >>",
        "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources <<>> /Contents [4 0 R ${complete ? "5 0 R" : "0"}] >>`,
        "<< /Length 4 >>\nstream\nq BT\nendstream",
        "<< /Length 4 >>\nstream\nET Q\nendstream",
      ]),
    );
    expect(doc.canMask(0)).toBe(complete);
  },
);
