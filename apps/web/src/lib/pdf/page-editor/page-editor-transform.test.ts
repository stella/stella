import {
  PDF,
  PdfArray,
  PdfDict,
  PdfName,
  PdfNumber,
  PdfRef,
  PdfStream,
  rgb,
} from "@libpdf/core";
import { beforeAll, describe, expect, test } from "bun:test";

import init from "@stll/pdf-engine/editor";
import editorPath from "@stll/pdf-engine/editor.wasm" with { type: "file" };

import type { PageCleanScan } from "./clean-scan-placement";
import { isPageTransformRequest } from "./page-editor-protocol";
import type { PagePlanEntry } from "./page-editor-protocol";
import { transformPagePlan } from "./page-editor-transform";

beforeAll(async () => {
  await init({ module_or_path: await Bun.file(editorPath).arrayBuffer() });
});

const sourceBytes = async (): Promise<Uint8Array> => {
  const pdf = PDF.create();
  for (const label of ["one", "two", "three"]) {
    const page = pdf.addPage({ width: 200, height: 300 });
    page.drawText(label, { x: 20, y: 260, size: 12, color: rgb(0, 0, 0) });
  }
  return pdf.save();
};

/**
 * One page whose MediaBox and offset CropBox sit on its /Parent node, as a
 * page tree may share them, instead of on the page itself.
 */
const inheritedBoxSourceBytes = async (): Promise<Uint8Array> => {
  const pdf = PDF.create();
  const page = pdf.addPage({ width: 400, height: 600 });
  page.dict.delete("MediaBox");
  const parentRef = page.dict.get("Parent");
  const parent =
    parentRef instanceof PdfRef ? pdf.getObject(parentRef) : parentRef;
  if (!(parent instanceof PdfDict)) {
    throw new TypeError("a created page always has a /Parent node");
  }
  const box = (values: readonly number[]) =>
    new PdfArray(values.map((value) => PdfNumber.of(value)));
  parent.set("MediaBox", box([0, 0, 400, 600]));
  parent.set("CropBox", box([100, 100, 300, 400]));
  return pdf.save();
};

const toArrayBuffer = (bytes: Uint8Array): ArrayBuffer => {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return buffer;
};

describe("page transformation plans", () => {
  test("rejects malformed worker input at the protocol boundary", () => {
    expect(
      isPageTransformRequest({
        requestId: 1,
        sources: [],
        pages: [],
        outputs: [[]],
      }),
    ).toBe(false);
  });

  test("reorders, removes, duplicates, rotates, and splits without mutating sources", async () => {
    const bytes = await sourceBytes();
    const snapshot = bytes.slice();
    const outputs = transformPagePlan({
      sources: [{ id: "source", bytes: toArrayBuffer(bytes) }],
      pages: [
        { id: "one", sourceId: "source", sourcePageIndex: 0, rotation: 0 },
        { id: "two", sourceId: "source", sourcePageIndex: 1, rotation: 90 },
        { id: "three", sourceId: "source", sourcePageIndex: 2, rotation: 0 },
      ],
      outputs: [["three", "two", "two"], ["one"]],
    });

    expect(bytes).toEqual(snapshot);
    expect(outputs).toHaveLength(2);
    const firstOutput = outputs.at(0);
    const secondOutput = outputs.at(1);
    if (!firstOutput || !secondOutput) {
      throw new Error("Expected two transformed outputs");
    }
    const first = await PDF.load(firstOutput);
    const second = await PDF.load(secondOutput);
    expect(first.getPageCount()).toBe(3);
    expect(second.getPageCount()).toBe(1);
    expect(first.getPage(1)?.rotation).toBe(90);
    const labels = (pdf: PDF) =>
      pdf.getPages().map((page) => page.extractText().text.trim());
    expect(labels(first)).toEqual(["three", "two", "two"]);
    expect(labels(second)).toEqual(["one"]);
  });

  test("applies normalized crop to a copied page", async () => {
    const bytes = await sourceBytes();
    const [output] = transformPagePlan({
      sources: [{ id: "source", bytes: toArrayBuffer(bytes) }],
      pages: [
        {
          id: "cropped",
          sourceId: "source",
          sourcePageIndex: 0,
          rotation: 0,
          crop: { x: 0.1, y: 0.2, width: 0.5, height: 0.6 },
        },
      ],
      outputs: [["cropped"]],
    });
    if (!output) {
      throw new Error("Expected one transformed output");
    }
    const pdf = await PDF.load(output);
    const crop = pdf.getPage(0)?.getCropBox();
    expect(crop?.x).toBeCloseTo(20);
    expect(crop?.y).toBeCloseTo(60);
    expect(crop?.width).toBeCloseTo(100);
    expect(crop?.height).toBeCloseTo(180);
  });

  test("crops relative to a CropBox the page inherits", async () => {
    const [output] = transformPagePlan({
      sources: [
        {
          id: "source",
          bytes: toArrayBuffer(await inheritedBoxSourceBytes()),
        },
      ],
      pages: [
        {
          id: "cropped",
          sourceId: "source",
          sourcePageIndex: 0,
          rotation: 0,
          crop: { x: 0.5, y: 0.5, width: 0.5, height: 0.5 },
        },
      ],
      outputs: [["cropped"]],
    });
    if (!output) {
      throw new Error("Expected one transformed output");
    }
    const crop = (await PDF.load(output)).getPage(0)?.getCropBox();
    expect(crop?.x).toBeCloseTo(200);
    expect(crop?.y).toBeCloseTo(250);
    expect(crop?.width).toBeCloseTo(100);
    expect(crop?.height).toBeCloseTo(150);
  });

  test.each([
    { rotation: 90 as const, x: 0.2, y: 0.1, width: 0.6, height: 0.7 },
    { rotation: 180 as const, x: 0.2, y: 0.2, width: 0.7, height: 0.6 },
    { rotation: 270 as const, x: 0.2, y: 0.2, width: 0.6, height: 0.7 },
  ])(
    "maps a visual left-edge crop through a $rotation-degree rotation",
    async ({ height, rotation, width, x, y }) => {
      const bytes = await sourceBytes();
      const [output] = transformPagePlan({
        sources: [{ id: "source", bytes: toArrayBuffer(bytes) }],
        pages: [
          {
            id: "cropped",
            sourceId: "source",
            sourcePageIndex: 0,
            rotation,
            crop: { x: 0.1, y: 0.2, width: 0.7, height: 0.6 },
          },
        ],
        outputs: [["cropped"]],
      });
      if (!output) {
        throw new Error("Expected one transformed output");
      }
      const pdf = await PDF.load(output);
      const crop = pdf.getPage(0)?.getCropBox();
      expect(crop?.x).toBeCloseTo(200 * x);
      expect(crop?.y).toBeCloseTo(300 * y);
      expect(crop?.width).toBeCloseTo(200 * width);
      expect(crop?.height).toBeCloseTo(300 * height);
    },
  );
});

describe("cleaned scan pages", () => {
  // 120 × 180 px at 144 DPI is 60 × 90 pt: smaller than the 200 × 300 pt
  // source page, so it keeps its physical size and is centred.
  const cleanScan = (format: "grayscale" | "binary") =>
    ({
      image: {
        pixels: new Uint8Array(120 * 180).fill(format === "binary" ? 255 : 200),
        width: 120,
        height: 180,
        format,
      },
      pageSize: { widthPoints: 200, heightPoints: 300 },
      dpi: 144,
    }) satisfies PageCleanScan;

  type CleanedOutputOptions = {
    crop?: PagePlanEntry["crop"];
    rotation: PagePlanEntry["rotation"];
    scan: PageCleanScan;
  };

  const cleanedOutput = async ({
    crop,
    rotation,
    scan,
  }: CleanedOutputOptions) => {
    const bytes = await sourceBytes();
    const page = {
      id: "cleaned",
      sourceId: "source",
      sourcePageIndex: 1,
      rotation,
      scan,
      ...(crop === undefined ? {} : { crop }),
    } satisfies PagePlanEntry;
    const request = {
      requestId: 1,
      sources: [{ id: "source", bytes: toArrayBuffer(bytes) }],
      pages: [page],
      outputs: [["cleaned"]],
    };
    expect(isPageTransformRequest(request)).toBe(true);
    const [output] = transformPagePlan(request);
    if (!output) {
      throw new Error("Expected one transformed output");
    }
    const pdf = await PDF.load(output);
    const emitted = pdf.getPage(0);
    if (!emitted) {
      throw new Error("Expected one emitted page");
    }
    return { pdf, page: emitted };
  };

  const embeddedImage = (
    pdf: PDF,
    page: NonNullable<ReturnType<PDF["getPage"]>>,
  ) => {
    const resolve = (value: unknown) =>
      value instanceof PdfRef ? pdf.getObject(value) : value;
    const xObjects = resolve(page.getResources().get("XObject"));
    if (!(xObjects instanceof PdfDict)) {
      throw new TypeError("Expected an XObject resource dictionary");
    }
    const images = [...xObjects.keys()].map((key) =>
      resolve(xObjects.get(key)),
    );
    expect(images).toHaveLength(1);
    const [image] = images;
    if (!(image instanceof PdfStream)) {
      throw new TypeError("Expected an image stream");
    }
    const number = (key: string) => {
      const value = image.get(key);
      return value instanceof PdfNumber ? value.value : null;
    };
    const name = (key: string) => {
      const value = image.get(key);
      return value instanceof PdfName ? value.value : null;
    };
    return {
      bitsPerComponent: number("BitsPerComponent"),
      colorSpace: name("ColorSpace"),
      height: number("Height"),
      subtype: name("Subtype"),
      width: number("Width"),
      decodedBytes: image.getDecodedData().byteLength,
    };
  };

  test.each([0, 90, 180, 270] as const)(
    "emits the applied page on the source page box at %i degrees",
    async (rotation) => {
      const { pdf, page } = await cleanedOutput({
        rotation,
        scan: cleanScan("grayscale"),
      });
      const box = page.getMediaBox();

      expect(page.rotation).toBe(rotation);
      expect(page.extractText().text.trim()).toBe("");
      expect(box.x).toBe(0);
      expect(box.y).toBe(0);
      expect(box.width).toBeCloseTo(200);
      expect(box.height).toBeCloseTo(300);
      expect(embeddedImage(pdf, page)).toEqual({
        bitsPerComponent: 8,
        colorSpace: "DeviceGray",
        height: 180,
        subtype: "Image",
        width: 120,
        decodedBytes: 120 * 180,
      });
    },
  );

  test("packs a binary scan to one bit per pixel", async () => {
    const { pdf, page } = await cleanedOutput({
      rotation: 0,
      scan: cleanScan("binary"),
    });

    expect(embeddedImage(pdf, page)).toMatchObject({
      bitsPerComponent: 1,
      colorSpace: "DeviceGray",
      decodedBytes: (120 / 8) * 180,
    });
  });

  test("still applies the page crop to a cleaned page", async () => {
    const { page } = await cleanedOutput({
      crop: { x: 0.1, y: 0.2, width: 0.5, height: 0.6 },
      rotation: 0,
      scan: cleanScan("grayscale"),
    });
    const crop = page.getCropBox();

    expect(crop.x).toBeCloseTo(20);
    expect(crop.y).toBeCloseTo(60);
    expect(crop.width).toBeCloseTo(100);
    expect(crop.height).toBeCloseTo(180);
  });

  test("thousands of repeated cleaned pages retain placement and share one embedded image", async () => {
    const bytes = await sourceBytes();
    const pageCount = 16_384;
    const [output] = transformPagePlan({
      sources: [{ id: "source", bytes: toArrayBuffer(bytes) }],
      pages: [
        {
          id: "cleaned",
          sourceId: "source",
          sourcePageIndex: 0,
          rotation: 90,
          crop: { x: 0.1, y: 0.2, width: 0.5, height: 0.6 },
          scan: {
            image: {
              pixels: new Uint8Array([255]),
              width: 1,
              height: 1,
              format: "binary",
            },
            pageSize: { widthPoints: 200, heightPoints: 300 },
            dpi: 144,
          },
        },
      ],
      outputs: [Array.from({ length: pageCount }, () => "cleaned")],
    });
    if (!output) {
      throw new Error("Expected one transformed output");
    }
    const pdf = await PDF.load(output);
    expect(pdf.getPageCount()).toBe(pageCount);
    const imageRefs = new Set<string>();
    for (const page of pdf.getPages()) {
      expect(page.rotation).toBe(90);
      const crop = page.getCropBox();
      expect(crop.x).toBeCloseTo(40);
      expect(crop.y).toBeCloseTo(30);
      expect(crop.width).toBeCloseTo(120);
      expect(crop.height).toBeCloseTo(150);
      const resource = page.getResources().get("XObject");
      const images =
        resource instanceof PdfRef ? pdf.getObject(resource) : resource;
      if (!(images instanceof PdfDict)) {
        throw new TypeError("Expected an image resource dictionary");
      }
      expect([...images.keys()]).toHaveLength(1);
      for (const key of images.keys()) {
        const image = images.get(key);
        if (!(image instanceof PdfRef)) {
          throw new TypeError("Expected a shared image reference");
        }
        imageRefs.add(image.toString());
      }
    }
    expect(imageRefs.size).toBe(1);
  });

  test("rejects a cleaned image whose pixels do not match its size", () => {
    const scan = cleanScan("grayscale");
    expect(
      isPageTransformRequest({
        requestId: 1,
        sources: [{ id: "source", bytes: new ArrayBuffer(8) }],
        pages: [
          {
            id: "cleaned",
            sourceId: "source",
            sourcePageIndex: 0,
            rotation: 0,
            scan: {
              ...scan,
              image: { ...scan.image, pixels: new Uint8Array(10) },
            },
          },
        ],
        outputs: [["cleaned"]],
      }),
    ).toBe(false);
  });
});
