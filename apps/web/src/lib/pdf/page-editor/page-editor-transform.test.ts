import { beforeAll, describe, expect, test } from "bun:test";

import initReader, { PdfDocument } from "@stll/pdf-engine";
import enginePath from "@stll/pdf-engine/darkline.wasm" with { type: "file" };
import init from "@stll/pdf-engine/editor";
import editorPath from "@stll/pdf-engine/editor.wasm" with { type: "file" };
import { PdfFixture, pdfObjects } from "@stll/pdf-engine/test-fixture";

import { pageGeometry } from "../page-geometry.fixture";
import { scanImage } from "../scan-image.fixture";
import type { PageCleanScan } from "./clean-scan-placement";
import { isPageTransformRequest } from "./page-editor-protocol";
import type { PagePlanEntry } from "./page-editor-protocol";
import { transformPagePlan } from "./page-editor-transform";

beforeAll(async () => {
  await initReader({
    module_or_path: await Bun.file(enginePath).arrayBuffer(),
  });
  await init({ module_or_path: await Bun.file(editorPath).arrayBuffer() });
});

const sourceBytes = () => {
  const pdf = new PdfFixture();
  for (const label of ["one", "two", "three"]) {
    const page = pdf.addPage({ width: 200, height: 300 });
    page.drawText(label, { x: 20, y: 260, size: 12 });
  }
  return pdf.bytes();
};

/**
 * One page whose MediaBox and offset CropBox sit on its /Parent node, as a
 * page tree may share them, instead of on the page itself.
 */
const inheritedBoxSourceBytes = () =>
  pdfObjects([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Count 1 /Kids [3 0 R] /MediaBox [0 0 400 600] /CropBox [100 100 300 400] >>",
    "<< /Type /Page /Parent 2 0 R /Resources <<>> >>",
  ]);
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

  test("reorders, removes, duplicates, rotates, and splits without mutating sources", () => {
    const bytes = sourceBytes();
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
    using first = new PdfDocument(firstOutput);
    using second = new PdfDocument(secondOutput);
    expect(first.pageCount).toBe(3);
    expect(second.pageCount).toBe(1);
    expect(pageGeometry(first, 1).rotation).toBe(90);
    const labels = (pdf: PdfDocument) =>
      Array.from({ length: pdf.pageCount }, (_, i) => pdf.text(i).trim());
    expect(labels(first)).toEqual(["three", "two", "two"]);
    expect(labels(second)).toEqual(["one"]);
  });

  test("applies normalized crop to a copied page", () => {
    const bytes = sourceBytes();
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
    using pdf = new PdfDocument(output);
    const crop = pageGeometry(pdf, 0);
    expect(crop.x).toBeCloseTo(20);
    expect(crop.y).toBeCloseTo(60);
    expect(crop.width).toBeCloseTo(100);
    expect(crop.height).toBeCloseTo(180);
  });

  test("crops relative to a CropBox the page inherits", () => {
    const [output] = transformPagePlan({
      sources: [
        {
          id: "source",
          bytes: toArrayBuffer(inheritedBoxSourceBytes()),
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
    using pdf = new PdfDocument(output);
    const crop = pageGeometry(pdf, 0);
    expect(crop.x).toBeCloseTo(200);
    expect(crop.y).toBeCloseTo(250);
    expect(crop.width).toBeCloseTo(100);
    expect(crop.height).toBeCloseTo(150);
  });

  test("crops a rotated page relative to the visible intersection of inherited boxes", () => {
    const bytes = pdfObjects([
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Kids [3 0 R] /Count 1 /MediaBox [0 0 400 600] /CropBox [-100 100 300 800] >>",
      "<< /Type /Page /Parent 2 0 R /Resources <<>> >>",
    ]);
    const [output] = transformPagePlan({
      sources: [{ id: "s", bytes: toArrayBuffer(bytes) }],
      pages: [
        {
          id: "p",
          sourceId: "s",
          sourcePageIndex: 0,
          rotation: 90,
          crop: { x: 0.1, y: 0.2, width: 0.7, height: 0.6 },
        },
      ],
      outputs: [["p"]],
    });
    if (!output) {
      throw new Error("Expected one transformed output");
    }
    using pdf = new PdfDocument(output);
    const crop = pageGeometry(pdf, 0);
    expect(crop.rotation).toBe(90);
    expect(crop.x).toBeCloseTo(60);
    expect(crop.y).toBeCloseTo(150);
    expect(crop.width).toBeCloseTo(180);
    expect(crop.height).toBeCloseTo(350);
  });

  test.each([
    { rotation: 90 as const, x: 0.2, y: 0.1, width: 0.6, height: 0.7 },
    { rotation: 180 as const, x: 0.2, y: 0.2, width: 0.7, height: 0.6 },
    { rotation: 270 as const, x: 0.2, y: 0.2, width: 0.6, height: 0.7 },
  ])(
    "maps a visual left-edge crop through a $rotation-degree rotation",
    ({ height, rotation, width, x, y }) => {
      const bytes = sourceBytes();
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
      using pdf = new PdfDocument(output);
      const crop = pageGeometry(pdf, 0);
      expect(crop.x).toBeCloseTo(200 * x);
      expect(crop.y).toBeCloseTo(300 * y);
      expect(crop.width).toBeCloseTo(200 * width);
      expect(crop.height).toBeCloseTo(300 * height);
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

  const cleanedOutput = ({ crop, rotation, scan }: CleanedOutputOptions) => {
    const bytes = sourceBytes();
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
    using pdf = new PdfDocument(output);
    expect(pdf.pageCount).toBe(1);
    return {
      box: pageGeometry(pdf, 0),
      text: pdf.text(0),
      image: scanImage(output),
    };
  };

  test.each([0, 90, 180, 270] as const)(
    "emits the applied page on the source page box at %i degrees",
    (rotation) => {
      const { box, text, image } = cleanedOutput({
        rotation,
        scan: cleanScan("grayscale"),
      });

      expect(box.rotation).toBe(rotation);
      expect(text.trim()).toBe("");
      expect(box.x).toBeCloseTo(0);
      expect(box.y).toBeCloseTo(0);
      expect(box.width).toBeCloseTo(200);
      expect(box.height).toBeCloseTo(300);
      expect(image.pixels.byteLength).toBe(120 * 180);
      expect(image).toMatchObject({
        bitsPerComponent: 8,
        colorSpace: "DeviceGray",
        height: 180,
        width: 120,
      });
    },
  );

  test("packs a binary scan to one bit per pixel", () => {
    const { image } = cleanedOutput({
      rotation: 0,
      scan: cleanScan("binary"),
    });

    expect(image.pixels.byteLength).toBe((120 / 8) * 180);
    expect(image).toMatchObject({
      bitsPerComponent: 1,
      colorSpace: "DeviceGray",
    });
  });

  test("still applies the page crop to a cleaned page", () => {
    const { box: crop } = cleanedOutput({
      crop: { x: 0.1, y: 0.2, width: 0.5, height: 0.6 },
      rotation: 0,
      scan: cleanScan("grayscale"),
    });

    expect(crop.x).toBeCloseTo(20);
    expect(crop.y).toBeCloseTo(60);
    expect(crop.width).toBeCloseTo(100);
    expect(crop.height).toBeCloseTo(180);
  });

  test("thousands of repeated cleaned pages retain placement and share one embedded image", () => {
    const bytes = sourceBytes();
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
    using pdf = new PdfDocument(output);
    expect(pdf.pageCount).toBe(pageCount);
    for (let index = 0; index < pdf.pageCount; index++) {
      const crop = pageGeometry(pdf, index);
      expect(crop.rotation).toBe(90);
      expect(crop.x).toBeCloseTo(40);
      expect(crop.y).toBeCloseTo(30);
      expect(crop.width).toBeCloseTo(120);
      expect(crop.height).toBeCloseTo(150);
    }
    const refs = Array.from(
      Buffer.from(output)
        .toString("latin1")
        .matchAll(/\/Scan\s+(\d+ \d+ R)/gu),
      (match) => match[1],
    );
    expect(refs).toHaveLength(pageCount);
    expect(new Set(refs).size).toBe(1);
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
