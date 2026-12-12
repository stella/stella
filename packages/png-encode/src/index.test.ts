import { describe, expect, test } from "bun:test";
import { inflateSync } from "node:zlib";

import { encodeRgbPng } from "./index";

const raster = (width: number, height: number) => {
  const rgb = new Uint8Array(width * height * 3);
  for (let index = 0; index < rgb.length; index++) {
    rgb[index] = (index * 37 + 11) % 256;
  }
  return { width, height, rgb };
};

/** The IDAT payload unfiltered back to RGB; only the Sub filter is expected. */
const unfilteredRgb = (png: Uint8Array, width: number, height: number) => {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  let offset = 8;
  const idat: Uint8Array[] = [];
  while (offset < png.length) {
    const length = view.getUint32(offset);
    const type = new TextDecoder().decode(png.subarray(offset + 4, offset + 8));
    if (type === "IDAT") {
      idat.push(png.subarray(offset + 8, offset + 8 + length));
    }
    offset += 12 + length;
  }
  const filtered = inflateSync(Buffer.concat(idat));
  const stride = width * 3;
  const rgb = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    expect(filtered[y * (stride + 1)]).toBe(1);
    for (let x = 0; x < stride; x++) {
      const left = x >= 3 ? (rgb[y * stride + x - 3] ?? 0) : 0;
      rgb[y * stride + x] =
        ((filtered[y * (stride + 1) + 1 + x] ?? 0) + left) % 256;
    }
  }
  return rgb;
};

describe("encodeRgbPng", () => {
  test("produces a PNG Bun.Image decodes at the raster's size", async () => {
    Bun.Image.backend = "bun";
    const metadata = await new Bun.Image(encodeRgbPng(raster(7, 5))).metadata();
    expect(metadata).toEqual({ width: 7, height: 5, format: "png" });
  });

  test("stores the raster's pixels losslessly", () => {
    const source = raster(13, 9);
    expect(unfilteredRgb(encodeRgbPng(source), 13, 9)).toEqual(source.rgb);
  });
});
