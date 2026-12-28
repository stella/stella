import { panic } from "better-result";
import { beforeAll, describe, expect, test } from "bun:test";
import { deflateSync } from "node:zlib";

import { rejectionOf } from "@stll/property-testing/rejection";

import { initSync, PdfDocument } from "./generated/darkline.js";
import enginePath from "./generated/darkline_bg.wasm" with { type: "file" };
import { splitJpeg, splitPng, withJpegSize } from "./image-fixture.ts";
import { type ImageHeader, readImageHeader } from "./image-header.ts";
import {
  type EmbeddableImageMimeType,
  type ImagePage,
  imagePagesToPdf,
} from "./image-pdf.ts";

beforeAll(async () => {
  initSync({ module: await Bun.file(enginePath).arrayBuffer() });
});

type EncodedImage = {
  bytes: Uint8Array;
  header: ImageHeader;
  mimeType: EmbeddableImageMimeType;
};

const imageToPdf = async ({ bytes, header, mimeType }: EncodedImage) => {
  const pdf = await imagePagesToPdf(
    [{ kind: "encoded", mimeType, bytes, orientation: header.orientation }],
    { maxBytes: 1024 * 1024 },
  );
  return pdf.type === "pdf" ? pdf.bytes : panic("The image fits its budget");
};

const pageCount = (pdf: Uint8Array) => {
  using document = new PdfDocument(pdf);
  return document.pageCount;
};

type Rendered = {
  pageWidth: number;
  pageHeight: number;
  colorAt: (fx: number, fy: number) => readonly [number, number, number];
};

/** Render the only page and sample colours at fractional positions (top-left origin). */
const renderOnlyPage = (pdfBytes: Uint8Array): Rendered => {
  using document = new PdfDocument(pdfBytes);
  expect(document.pageCount).toBe(1);
  const pageWidth = document.width(0);
  const pageHeight = document.height(0);
  const width = Math.floor(pageWidth);
  const height = Math.floor(pageHeight);
  const rgba = document.render(0, width, height);
  return {
    pageWidth,
    pageHeight,
    colorAt: (fx, fy) => {
      const x = Math.floor(width * fx);
      const y = Math.floor(height * fy);
      const index = (y * width + x) * 4;
      return [rgba[index] ?? 0, rgba[index + 1] ?? 0, rgba[index + 2] ?? 0];
    },
  };
};

const isRed = ([r, g, b]: readonly [number, number, number]) =>
  r > 200 && g < 60 && b < 60;
const isBlue = ([r, g, b]: readonly [number, number, number]) =>
  b > 200 && r < 60 && g < 60;

describe("image to PDF without a browser", () => {
  test.each(["rgb", "rgba", "palette"] as const)(
    "a %s PNG keeps its pixels and page size",
    async (color) => {
      const png = splitPng(64, 32, color);
      const header = readImageHeader(png, "image/png");
      expect(header).toMatchObject({ width: 64, height: 32, orientation: 1 });
      if (header === null) {
        return;
      }

      const pdf = await imageToPdf({
        bytes: png,
        header,
        mimeType: "image/png",
      });

      const rendered = renderOnlyPage(pdf);
      expect(rendered.pageWidth).toBeCloseTo(48, 3);
      expect(rendered.pageHeight).toBeCloseTo(24, 3);
      expect(isRed(rendered.colorAt(0.25, 0.5))).toBe(true);
      expect(isBlue(rendered.colorAt(0.75, 0.5))).toBe(true);
    },
  );

  test("a JPEG is stored as-is (DCT) in a one-page PDF sized to the image", async () => {
    const jpeg = await splitJpeg(64, 32, 1);
    const header = readImageHeader(jpeg, "image/jpeg");
    expect(header).toMatchObject({ width: 64, height: 32, orientation: 1 });
    if (header === null) {
      return;
    }

    const pdf = await imageToPdf({
      bytes: jpeg,
      header,
      mimeType: "image/jpeg",
    });

    expect(Buffer.from(pdf).includes(jpeg)).toBe(true);
    expect(new TextDecoder("latin1").decode(pdf)).toContain("/DCTDecode");
    const rendered = renderOnlyPage(pdf);
    expect(rendered.pageWidth).toBeCloseTo(48, 3);
    expect(rendered.pageHeight).toBeCloseTo(24, 3);
    expect(isRed(rendered.colorAt(0.25, 0.5))).toBe(true);
    expect(isBlue(rendered.colorAt(0.75, 0.5))).toBe(true);
  });

  // Stored image: left half red, right half blue (64 x 32). Where each half
  // lands once the EXIF orientation is applied, as a viewer displays it.
  const ORIENTED = [
    { orientation: 1, size: [48, 24], red: [0.25, 0.5], blue: [0.75, 0.5] },
    { orientation: 2, size: [48, 24], red: [0.75, 0.5], blue: [0.25, 0.5] },
    { orientation: 3, size: [48, 24], red: [0.75, 0.5], blue: [0.25, 0.5] },
    { orientation: 4, size: [48, 24], red: [0.25, 0.5], blue: [0.75, 0.5] },
    { orientation: 5, size: [24, 48], red: [0.5, 0.25], blue: [0.5, 0.75] },
    { orientation: 6, size: [24, 48], red: [0.5, 0.25], blue: [0.5, 0.75] },
    { orientation: 7, size: [24, 48], red: [0.5, 0.75], blue: [0.5, 0.25] },
    { orientation: 8, size: [24, 48], red: [0.5, 0.75], blue: [0.5, 0.25] },
  ] as const;

  test.each(ORIENTED)(
    "EXIF orientation $orientation is applied to the page",
    async ({ orientation, size, red, blue }) => {
      const jpeg = await splitJpeg(64, 32, orientation);
      const header = readImageHeader(jpeg, "image/jpeg");
      expect(header?.orientation).toBe(orientation);
      if (header === null) {
        return;
      }

      const rendered = renderOnlyPage(
        await imageToPdf({ bytes: jpeg, header, mimeType: "image/jpeg" }),
      );

      expect(rendered.pageWidth).toBeCloseTo(size[0], 3);
      expect(rendered.pageHeight).toBeCloseTo(size[1], 3);
      expect(isRed(rendered.colorAt(red[0], red[1]))).toBe(true);
      expect(isBlue(rendered.colorAt(blue[0], blue[1]))).toBe(true);
    },
  );
});

describe("image pages under a byte budget", () => {
  /** Decoded pages, counting how many were asked for. */
  const scannedPages = (count: number) => {
    const pulled = { count: 0 };
    const pages = (function* scans(): Generator<ImagePage> {
      for (let index = 0; index < count; index += 1) {
        pulled.count += 1;
        const rgba = new Uint8Array(64 * 32 * 4);
        for (let offset = 0; offset < rgba.length; offset += 4) {
          // Grey noise, so each page deflates to a few kilobytes.
          const grey = (offset * 2_654_435_761 + index) % 251;
          rgba.set([grey, grey, grey, 255], offset);
        }
        yield { kind: "rgba", width: 64, height: 32, rgba, orientation: 1 };
      }
    })();
    return { pages, pulled };
  };

  test("stops at the page that passes the budget and decodes no further", async () => {
    const { pages, pulled } = scannedPages(10);
    expect(await imagePagesToPdf(pages, { maxBytes: 1 })).toEqual({
      type: "too-large",
    });
    expect(pulled.count).toBe(1);
  });

  test("stores grey and alpha separately and counts both against the budget", async () => {
    const rgba = new Uint8Array(32 * 16 * 4);
    for (let i = 0; i < rgba.length; i += 4) {
      rgba[i + 3] = i % (32 * 4) < 16 * 4 ? 255 : 0;
    }
    const page = {
      kind: "rgba",
      orientation: 1,
      width: 32,
      height: 16,
      rgba,
    } as const;
    const result = await imagePagesToPdf([page], { maxBytes: 1024 * 1024 });
    expect(result.type).toBe("pdf");
    if (result.type === "pdf") {
      const pdf = new TextDecoder("latin1").decode(result.bytes);
      expect(pdf).toContain("/DeviceGray");
      expect(pdf).toContain("/SMask");
      const rendered = renderOnlyPage(result.bytes);
      expect(rendered.colorAt(0.25, 0.5)).toEqual([0, 0, 0]);
      expect(rendered.colorAt(0.75, 0.5)).toEqual([255, 255, 255]);
    }
    const greyBytes = deflateSync(new Uint8Array(32 * 16)).length;
    expect(await imagePagesToPdf([page], { maxBytes: greyBytes })).toEqual({
      type: "too-large",
    });
  });

  test("keeps every page that fits", async () => {
    const { pages, pulled } = scannedPages(10);
    const pdf = await imagePagesToPdf(pages, { maxBytes: 1024 * 1024 });
    expect(pdf.type).toBe("pdf");
    expect(pulled.count).toBe(10);
    if (pdf.type === "pdf") {
      expect(pageCount(pdf.bytes)).toBe(10);
    }
  });
});

describe("image pages over the pixel limit", () => {
  const declaresTooMany = { width: 8001, height: 5000 };

  test("the largest page the limit admits is written", async () => {
    const jpeg = withJpegSize(await splitJpeg(64, 32, 1), {
      width: 8000,
      height: 5000,
    });
    const header = readImageHeader(jpeg, "image/jpeg");
    expect(header).toMatchObject({ width: 8000, height: 5000 });
    const pdf = await imageToPdf({
      bytes: jpeg,
      header: header ?? panic("The fixture has a header"),
      mimeType: "image/jpeg",
    });
    expect(pageCount(pdf)).toBe(1);
  });

  test.each(["jpeg", "rgba"] as const)("refuses a %s page", async (kind) => {
    const pages = {
      jpeg: {
        kind: "encoded",
        mimeType: "image/jpeg",
        bytes: withJpegSize(await splitJpeg(64, 32, 1), declaresTooMany),
        orientation: 1,
      },
      // Refused on its declared size, before its pixels are read.
      rgba: {
        kind: "rgba",
        ...declaresTooMany,
        rgba: new Uint8Array(),
        orientation: 1,
      },
    } as const satisfies Record<typeof kind, ImagePage>;
    expect(
      String(
        await rejectionOf(
          imagePagesToPdf([pages[kind]], { maxBytes: 1024 * 1024 }),
        ),
      ),
    ).toContain("exceeds the pixel limit");
  });
});

test.each([
  { width: 0, height: 5 },
  { width: 5, height: 0 },
  // The pixel count matches the bytes, so only the signs give it away.
  { width: -2, height: -2 },
  { width: 0.5, height: 8 },
  { width: Number.NaN, height: 1 },
])("refuses decoded pixels of size $width x $height", async (size) => {
  const page = {
    kind: "rgba",
    ...size,
    rgba: new Uint8Array(16),
    orientation: 1,
  } as const satisfies ImagePage;
  expect(
    String(
      await rejectionOf(imagePagesToPdf([page], { maxBytes: 1024 * 1024 })),
    ),
  ).toContain("positive whole width and height");
});
