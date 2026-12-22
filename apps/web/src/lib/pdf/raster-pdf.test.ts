import { PDF, PdfDict, PdfRef, PdfStream } from "@libpdf/core";
import { beforeAll, expect, test } from "bun:test";

import init, { RasterPdf } from "@stll/pdf-engine/editor";
import editorPath from "@stll/pdf-engine/editor.wasm" with { type: "file" };

beforeAll(async () => {
  await init({ module_or_path: await Bun.file(editorPath).arrayBuffer() });
});

test("masked exports contain only the visible pixels at the original page size", async () => {
  using output = new RasterPdf();
  output.append(
    3,
    1,
    200,
    300,
    Uint8Array.of(0, 0, 0, 255, 218, 74, 20, 255, 91, 72, 43, 0),
  );
  output.append(1, 1, 400, 250, Uint8Array.of(255, 255, 255, 255));
  const pdf = await PDF.load(output.finish());
  expect(pdf.getPageCount()).toBe(2);
  expect(pdf.getAttachments().size).toBe(0);
  expect(pdf.getPage(1)?.width).toBe(400);
  const page = pdf.getPage(0);
  expect(page?.width).toBe(200);
  expect(page?.height).toBe(300);
  expect(page?.extractText().text).toBe("");
  const resolve = (item: unknown) =>
    item instanceof PdfRef ? pdf.getObject(item) : item;
  const objects = resolve(page?.getResources().get("XObject"));
  if (!(objects instanceof PdfDict)) {
    throw new TypeError("Expected page resources");
  }
  const images = [...objects.keys()].map((key) => resolve(objects.get(key)));
  expect(images).toHaveLength(1);
  const [image] = images;
  if (!(image instanceof PdfStream)) {
    throw new TypeError("Expected an image stream");
  }
  expect([...image.getDecodedData()]).toEqual([
    0, 0, 0, 218, 74, 20, 255, 255, 255,
  ]);
});

test("the raster writer rejects incomplete pixels", () => {
  using output = new RasterPdf();
  expect(() => output.append(2, 1, 200, 300, new Uint8Array(4))).toThrow(
    "invalid_pixels",
  );
});
