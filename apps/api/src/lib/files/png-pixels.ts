/** Decode non-interlaced, 8-bit PNG samples for image PDFs and OCR. */
import { Result } from "better-result";
import { inflateSync } from "node:zlib";

import { readImageTag } from "@/api/lib/files/image-header";
import { LIMITS } from "@/api/lib/limits";

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const COLOR_TYPE_CHANNELS = new Map([
  [0, 1],
  [2, 3],
  [3, 1],
  [4, 2],
  [6, 4],
]);

export type PngPixels = { width: number; height: number; rgba: Uint8Array };

const paeth = (left: number, up: number, upLeft: number) => {
  const estimate = left + up - upLeft;
  const toLeft = Math.abs(estimate - left);
  const toUp = Math.abs(estimate - up);
  const toUpLeft = Math.abs(estimate - upLeft);
  if (toLeft <= toUp && toLeft <= toUpLeft) {
    return left;
  }
  return toUp <= toUpLeft ? up : upLeft;
};

type Predictor = (left: number, up: number, upLeft: number) => number;

/** What each PNG filter type (0 to 4) adds back to a filtered byte. */
const PREDICTORS: readonly Predictor[] = [
  () => 0,
  (left) => left,
  (_left, up) => up,
  (left, up) => Math.floor((left + up) / 2),
  paeth,
];

type PngLayout = {
  width: number;
  height: number;
  channels: number;
  colorType: number;
  palette?: Uint8Array;
  transparency?: Uint8Array;
  /** The IDAT chunks' bodies, in order. */
  data: Uint8Array[];
};

/** The header and image data of a PNG this reads, or `null`. */
const readChunks = (png: Uint8Array): PngLayout | null => {
  if (!SIGNATURE.every((byte, index) => png[index] === byte)) {
    return null;
  }
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  let offset = SIGNATURE.length;
  const layout: PngLayout = {
    channels: 0,
    colorType: -1,
    data: [],
    height: 0,
    width: 0,
  };
  while (offset + 8 <= png.length) {
    const length = view.getUint32(offset);
    const type = readImageTag(png, offset + 4);
    if (type === null) {
      return null;
    }
    const body = png.subarray(offset + 8, offset + 8 + length);
    if (body.length !== length || offset + 12 + length > png.length) {
      return null;
    }
    if (type === "IHDR") {
      if (length !== 13 || offset !== SIGNATURE.length) {
        return null;
      }
      layout.width = view.getUint32(offset + 8);
      layout.height = view.getUint32(offset + 12);
      layout.colorType = body[9] ?? -1;
      layout.channels = COLOR_TYPE_CHANNELS.get(layout.colorType) ?? 0;
      // Only 8-bit, non-interlaced images.
      if (png[offset + 16] !== 8 || png[offset + 20] !== 0) {
        return null;
      }
    } else if (type === "PLTE") {
      if (length === 0 || length > 768 || length % 3 !== 0) {
        return null;
      }
      layout.palette = body;
    } else if (type === "tRNS") {
      layout.transparency = body;
    } else if (type === "IDAT") {
      layout.data.push(body);
    } else if (type === "IEND") {
      break;
    }
    // Length, type, body and CRC.
    offset += 12 + length;
  }
  const complete =
    layout.width > 0 &&
    layout.height > 0 &&
    layout.width * layout.height <= LIMITS.imageDerivativeSourcePixelsMax &&
    layout.channels > 0 &&
    layout.data.length > 0;
  return complete ? layout : null;
};

/** Expand a reconstructed row directly into its destination. */
const writeRow = (
  { channels, width, colorType, palette, transparency }: PngLayout,
  row: Uint8Array,
  rgba: Uint8Array,
  start: number,
): boolean => {
  if (channels === 4) {
    rgba.set(row, start);
    return true;
  }
  for (let x = 0; x < width; x++) {
    const target = start + x * 4;
    const source = x * channels;
    const first = row[source] ?? 0;
    if (colorType === 3) {
      const at = first * 3;
      if (palette === undefined || at + 2 >= palette.length) {
        return false;
      }
      rgba[target] = palette[at] ?? 0;
      rgba[target + 1] = palette[at + 1] ?? 0;
      rgba[target + 2] = palette[at + 2] ?? 0;
      rgba[target + 3] = transparency?.[first] ?? 255;
      continue;
    }
    const green = channels === 3 ? (row[source + 1] ?? 0) : first;
    const blue = channels === 3 ? (row[source + 2] ?? 0) : first;
    rgba[target] = first;
    rgba[target + 1] = green;
    rgba[target + 2] = blue;
    if (channels === 2) {
      rgba[target + 3] = row[source + 1] ?? 255;
      continue;
    }
    // A tRNS grey value or RGB triplet uses two bytes per sample.
    const transparent =
      transparency?.[0] === 0 &&
      transparency[1] === first &&
      (channels === 1 ||
        (transparency[2] === 0 &&
          transparency[3] === green &&
          transparency[4] === 0 &&
          transparency[5] === blue));
    rgba[target + 3] = transparent ? 0 : 255;
  }
  return true;
};

/** Filtered scanlines back to RGBA, or `null` for an unknown filter type. */
const unfilter = (
  filtered: Uint8Array,
  layout: PngLayout,
): Uint8Array | null => {
  const { channels, height, width, colorType, palette, transparency } = layout;
  if (
    transparency !== undefined &&
    !(
      (colorType === 0 && transparency.length === 2) ||
      (colorType === 2 && transparency.length === 6) ||
      (colorType === 3 && transparency.length <= (palette?.length ?? 0) / 3)
    )
  ) {
    return null;
  }
  const stride = width * channels;
  const rgba = new Uint8Array(width * height * 4);
  let previous = new Uint8Array(stride);
  let current = new Uint8Array(stride);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    const predict = PREDICTORS[filtered[rowStart] ?? -1];
    if (predict === undefined) {
      return null;
    }
    for (let x = 0; x < stride; x += 1) {
      const left = x >= channels ? (current[x - channels] ?? 0) : 0;
      const upLeft = x >= channels ? (previous[x - channels] ?? 0) : 0;
      // A Uint8Array stores the sum modulo 256, as the filters define it.
      current[x] =
        (filtered[rowStart + 1 + x] ?? 0) +
        predict(left, previous[x] ?? 0, upLeft);
    }
    if (!writeRow(layout, current, rgba, y * width * 4)) {
      return null;
    }
    [previous, current] = [current, previous];
  }
  return rgba;
};

/**
 * The image's RGBA pixels, or `null` for any PNG this does not read (another
 * bit depth, interlacing, a malformed stream or an over-budget canvas).
 */
export const readPngPixels = (png: Uint8Array): PngPixels | null => {
  const layout = readChunks(png);
  if (layout === null) {
    return null;
  }
  const scanlineBytes = (layout.width * layout.channels + 1) * layout.height;
  const inflated = Result.try(() =>
    inflateSync(Buffer.concat(layout.data), { maxOutputLength: scanlineBytes }),
  );
  if (Result.isError(inflated) || inflated.value.length !== scanlineBytes) {
    return null;
  }
  const rgba = unfilter(inflated.value, layout);
  return rgba === null
    ? null
    : { height: layout.height, rgba, width: layout.width };
};
