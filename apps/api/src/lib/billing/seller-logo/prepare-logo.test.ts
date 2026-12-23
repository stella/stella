import { describe, expect, test } from "bun:test";
import { deflateSync } from "node:zlib";

import { SELLER_LOGO_INVALID_REASON } from "@stll/api-contract/seller-logo";
import { readImageHeader } from "@stll/pdf-engine/image-header";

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

/** A baseline 16x8 grey JPEG with its metadata segments removed. */
const GREY_JPEG_16X8 =
  "/9j/4AAQSkZJRgABAQAASABIAAD/wAARCAAIABADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9sAQwAGBgYGBgYKBgYKDgoKCg4SDg4ODhIXEhISEhIXHBcXFxcXFxwcHBwcHBwcIiIiIiIiJycnJycsLCwsLCwsLCws/9sAQwEHBwcLCgsTCgoTLh8aHy4uLi4uLi4uLi4uLi4uLi4uLi4uLi4uLi4uLi4uLi4uLi4uLi4uLi4uLi4uLi4uLi4u/90ABAAB/9oADAMBAAIRAxEAPwAooooA/9k=";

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

  test.each([
    ["a small PNG", solidPng(40, 10), "image/png", { width: 40, height: 10 }],
    [
      "a large PNG",
      solidPng(4000, 1000),
      "image/png",
      { width: 4000, height: 1000 },
    ],
    [
      "a JPEG",
      new Uint8Array(Buffer.from(GREY_JPEG_16X8, "base64")),
      "image/jpeg",
      { width: 16, height: 8 },
    ],
  ])(
    "%s is redrawn as a PNG filling the printed box",
    async (_label, bytes, mimeType, intrinsic) => {
      const prepared = (await prepare(bytes, mimeType)).unwrap();
      expect(prepared.format).toBe("png");
      const header = readImageHeader(prepared.bytes, "image/png");
      const zoom = Math.min(
        SELLER_LOGO_PIXEL_BOX.height / intrinsic.height,
        SELLER_LOGO_PIXEL_BOX.width / intrinsic.width,
      );
      expect(header).toMatchObject({
        width: Math.round(intrinsic.width * zoom),
        height: Math.round(intrinsic.height * zoom),
      });
    },
  );

  test("a raster wider than the box is bounded by the box's width", async () => {
    const prepared = (
      await prepare(solidPng(SELLER_LOGO_MAX_RASTER_SIDE_PX, 10), "image/png")
    ).unwrap();
    expect(readImageHeader(prepared.bytes, "image/png")).toMatchObject({
      width: SELLER_LOGO_PIXEL_BOX.width,
      height: Math.max(
        1,
        Math.round(
          (10 * SELLER_LOGO_PIXEL_BOX.width) / SELLER_LOGO_MAX_RASTER_SIDE_PX,
        ),
      ),
    });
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
