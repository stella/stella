import { crc32, deflateSync } from "node:zlib";

/** Row-major 8-bit RGB pixels, `width * height * 3` bytes. */
export type RgbRaster = { width: number; height: number; rgb: Uint8Array };

const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const PNG_COLOR_TYPE_RGB = 2;
const RGB_BYTES_PER_PIXEL = 3;
const PNG_FILTER_SUB = 1;

const pngChunk = (type: string, data: Uint8Array): Uint8Array => {
  const typeBytes = new TextEncoder().encode(type);
  const chunk = new Uint8Array(12 + data.length);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, data.length);
  chunk.set(typeBytes, 4);
  chunk.set(data, 8);
  view.setUint32(8 + data.length, crc32(chunk.subarray(4, 8 + data.length)));
  return chunk;
};

const concatBytes = (parts: Uint8Array[]): Uint8Array => {
  const bytes = new Uint8Array(
    parts.reduce((total, part) => total + part.length, 0),
  );
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
};

/**
 * Truecolour 8-bit PNG, the lossless input `Bun.Image` decodes and
 * re-encodes from: `Bun.Image` takes encoded bytes only, never raw pixels.
 * Every row uses the Sub filter, which suits flat fills and page renders.
 */
export const encodeRgbPng = ({ width, height, rgb }: RgbRaster): Uint8Array => {
  const stride = width * RGB_BYTES_PER_PIXEL;
  const filtered = new Uint8Array((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const source = y * stride;
    const target = y * (stride + 1);
    filtered[target] = PNG_FILTER_SUB;
    for (let x = 0; x < stride; x++) {
      const left =
        x >= RGB_BYTES_PER_PIXEL
          ? (rgb[source + x - RGB_BYTES_PER_PIXEL] ?? 0)
          : 0;
      filtered[target + 1 + x] = ((rgb[source + x] ?? 0) - left + 256) % 256;
    }
  }
  const header = new Uint8Array(13);
  const headerView = new DataView(header.buffer);
  headerView.setUint32(0, width);
  headerView.setUint32(4, height);
  header[8] = 8;
  header[9] = PNG_COLOR_TYPE_RGB;
  return concatBytes([
    PNG_SIGNATURE,
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(filtered)),
    pngChunk("IEND", new Uint8Array(0)),
  ]);
};
