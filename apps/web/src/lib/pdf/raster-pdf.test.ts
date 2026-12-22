import { beforeAll, expect, test } from "bun:test";

import initReader, { PdfDocument } from "@stll/pdf-engine";
import enginePath from "@stll/pdf-engine/darkline.wasm" with { type: "file" };
import init, { RasterPdf } from "@stll/pdf-engine/editor";
import editorPath from "@stll/pdf-engine/editor.wasm" with { type: "file" };

import { scanImage } from "./scan-image.fixture";

beforeAll(async () => {
  await initReader({
    module_or_path: await Bun.file(enginePath).arrayBuffer(),
  });
  await init({ module_or_path: await Bun.file(editorPath).arrayBuffer() });
});

test("masked exports contain only the visible pixels at the original page size", () => {
  using output = new RasterPdf();
  output.append(
    3,
    1,
    200,
    300,
    Uint8Array.of(0, 0, 0, 255, 218, 74, 20, 255, 91, 72, 43, 0),
  );
  output.append(1, 1, 400, 250, Uint8Array.of(255, 255, 255, 255));
  const bytes = output.finish();
  using pdf = new PdfDocument(bytes);
  expect(pdf.pageCount).toBe(2);
  expect(pdf.hasEmbeddedFiles).toBe(false);
  expect(pdf.width(1)).toBe(400);
  expect(pdf.width(0)).toBe(200);
  expect(pdf.height(0)).toBe(300);
  expect(pdf.text(0).trim()).toBe("");
  expect([...scanImage(bytes).pixels]).toEqual([
    0, 0, 0, 218, 74, 20, 255, 255, 255,
  ]);
});

test("the raster writer rejects incomplete pixels", () => {
  using output = new RasterPdf();
  expect(() => output.append(2, 1, 200, 300, new Uint8Array(4))).toThrow(
    "invalid_pixels",
  );
});
