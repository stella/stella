import { describe, expect, test } from "bun:test";
import { deflateSync } from "node:zlib";

import { SELLER_LOGO_INVALID_REASON } from "@stll/api-contract/seller-logo";

import { testScannedFile } from "@/api/tests/helpers/scanned-file";

import { prepareSellerLogo } from "./prepare-logo";
import {
  SELLER_LOGO_MAX_RASTER_SIDE_PX,
  SELLER_LOGO_PIXEL_BOX,
} from "./print-size";
import { rasterizeSvgLogo } from "./rasterize-svg";

const exactBuffer = (bytes: Uint8Array): ArrayBuffer => bytes.slice().buffer;

const svgBytes = new TextEncoder().encode(
  '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="10"><rect width="40" height="10"/></svg>',
);

/** A PNG signature and header chunk stating the given size; no pixel data. */
const pngHeader = (width: number, height: number) => {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const view = new DataView(bytes.buffer);
  view.setUint32(8, 13);
  bytes.set(new TextEncoder().encode("IHDR"), 12);
  view.setUint32(16, width);
  view.setUint32(20, height);
  bytes.set([8, 6, 0, 0, 0], 24);
  return bytes;
};

const chunk = (type: string, data: Uint8Array) => {
  const typed = new Uint8Array([...new TextEncoder().encode(type), ...data]);
  const bytes = new Uint8Array(12 + data.length);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, data.length);
  bytes.set(typed, 4);
  view.setUint32(8 + data.length, Bun.hash.crc32(typed));
  return bytes;
};

/** A complete opaque black PNG of the given size. */
const solidPng = (width: number, height: number) => {
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  header.set([8, 6, 0, 0, 0], 8);
  // Each row: filter byte 0, then opaque black RGBA pixels.
  const row = new Uint8Array(1 + width * 4);
  for (let x = 0; x < width; x += 1) {
    row[1 + x * 4 + 3] = 255;
  }
  const raw = new Uint8Array(row.length * height);
  for (let y = 0; y < height; y += 1) {
    raw.set(row, y * row.length);
  }
  return new Uint8Array([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    ...chunk("IHDR", header),
    ...chunk("IDAT", deflateSync(raw)),
    ...chunk("IEND", new Uint8Array()),
  ]);
};

const prepare = async (bytes: Uint8Array, mimeType: string) =>
  await prepareSellerLogo(
    testScannedFile({ bytes: exactBuffer(bytes), mimeType }),
  );

describe("preparing a seller logo", () => {
  test("an SVG is stored as a PNG at the printed height's resolution", async () => {
    const prepared = (await prepare(svgBytes, "image/svg+xml")).unwrap();
    expect(prepared.format).toBe("png");
    const rendered = (await rasterizeSvgLogo(svgBytes)).unwrap();
    expect(rendered.heightPx).toBe(SELLER_LOGO_PIXEL_BOX.height);
    expect(prepared.bytes).toEqual(rendered.png);
  });

  test("a PNG is kept byte for byte", async () => {
    const png = (await rasterizeSvgLogo(svgBytes)).unwrap().png;
    const prepared = (await prepare(png, "image/png")).unwrap();
    expect(prepared).toEqual({ format: "png", bytes: png });
  });

  test.each([
    [SELLER_LOGO_MAX_RASTER_SIDE_PX + 1, 10],
    [10, SELLER_LOGO_MAX_RASTER_SIDE_PX + 1],
  ])(
    "refuses a %dx%d raster beyond the per-side bound",
    async (width, height) => {
      const result = await prepare(pngHeader(width, height), "image/png");
      expect(result.isErr() && result.error.reason).toBe(
        SELLER_LOGO_INVALID_REASON.oversizedImage,
      );
    },
  );

  test("accepts a raster exactly at the bound", async () => {
    const bytes = solidPng(SELLER_LOGO_MAX_RASTER_SIDE_PX, 1);
    expect((await prepare(bytes, "image/png")).isOk()).toBe(true);
  });

  test("refuses a raster whose header reads but whose image data does not", async () => {
    const complete = solidPng(40, 10);
    expect((await prepare(complete, "image/png")).isOk()).toBe(true);
    for (const bytes of [pngHeader(40, 10), complete.subarray(0, 60)]) {
      const result = await prepare(bytes, "image/png");
      expect(result.isErr() && result.error.reason).toBe(
        SELLER_LOGO_INVALID_REASON.unreadableImage,
      );
    }
  });

  test.each([
    [
      new Uint8Array([1, 2, 3]),
      "image/png",
      SELLER_LOGO_INVALID_REASON.unreadableImage,
    ],
    [
      new Uint8Array([1, 2, 3]),
      "image/jpeg",
      SELLER_LOGO_INVALID_REASON.unreadableImage,
    ],
    [
      pngHeader(10, 10),
      "image/gif",
      SELLER_LOGO_INVALID_REASON.unsupportedType,
    ],
    [svgBytes, "image/png", SELLER_LOGO_INVALID_REASON.unreadableImage],
  ])("refuses %p declared as %s", async (bytes, mimeType, reason) => {
    const result = await prepare(bytes, mimeType);
    expect(result.isErr() && result.error.reason).toBe(reason);
  });
});
