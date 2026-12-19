import { PDF } from "@libpdf/core";
import { beforeAll, expect, test } from "bun:test";

import init, { PdfDocument } from "@stll/pdf-engine";
import enginePath from "@stll/pdf-engine/darkline.wasm" with { type: "file" };

import { rotationOf, viewportFor } from "./viewer-geometry";

beforeAll(async () => {
  await init({ module_or_path: await Bun.file(enginePath).arrayBuffer() });
});
test.each([0, 90, 180, 270] as const)(
  "maps search and manual masks through a %i degree page",
  async (angle) => {
    const source = PDF.create();
    const page = source.addPage({ width: 400, height: 160 });
    page.setRotation(angle);
    page.drawText("Delivery", { x: 45, y: 90, size: 24 });
    using doc = new PdfDocument(await source.save());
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
    } finally {
      for (const line of lines) {
        line.free();
      }
    }
  },
);
test("rejects outlined content when checking a text page for masking", async () => {
  const source = PDF.create();
  const page = source.addPage({ width: 400, height: 160 });
  page.drawText("Delivery", { x: 45, y: 90, size: 24 });
  page.drawRectangle({ x: 10, y: 15, width: 20, height: 30 });
  using doc = new PdfDocument(await source.save());
  expect(doc.canMask(0)).toBe(false);
});
