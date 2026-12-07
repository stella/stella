import { initWasm, Resvg } from "@resvg/resvg-wasm";
import { Result } from "better-result";

import { SELLER_LOGO_INVALID_REASON } from "@stll/api-contract/seller-logo";

import interRegularPath from "@/api/lib/billing/invoice-pdf/typst/fonts/Inter-Regular.ttf" with { type: "file" };

import { SellerLogoInvalidError } from "./errors";
import { SELLER_LOGO_PIXEL_BOX } from "./print-size";

// Bundled with the API like the Typst compiler's module: the image has no
// node_modules to resolve it from at run time.
import resvgWasmPath from "#resvg.wasm" with { type: "file" };

let initialized: Promise<void> | null = null;

const initialize = async () => {
  initialized ??= Bun.file(resvgWasmPath)
    .arrayBuffer()
    .then(async (bytes) => initWasm(bytes));
  return initialized;
};

let fonts: Promise<Uint8Array[]> | null = null;

const fontBuffers = async () => {
  fonts ??= Bun.file(interRegularPath)
    .bytes()
    .then((bytes) => [bytes]);
  return fonts;
};

export type RasterizedLogo = {
  png: Uint8Array;
  widthPx: number;
  heightPx: number;
};

type RendererFont = { fontBuffers: Uint8Array[]; defaultFontFamily: string };

type Region = { x: number; y: number; width: number; height: number };

// A pixel is margin when it is transparent or, demultiplied, close to white:
// the paper shows through either way.
const MARGIN_MIN_CHANNEL = 245;
const MARGIN_MAX_ALPHA = 8;

/**
 * The pixel rectangle holding a rendered logo's ink: its pixels that are
 * neither transparent nor near-white. A drawing that is all near-white (a
 * light logo on transparency) keeps its opaque pixels instead. Null when no
 * pixel is visible at all.
 */
export const inkRegion = ({
  pixels,
  width,
}: {
  pixels: Uint8Array;
  width: number;
}): Region | null => {
  const bounds = (ink: (index: number) => boolean) => {
    let [left, top, right, bottom] = [width, Infinity, -1, -1];
    for (let index = 0; index < pixels.length; index += 4) {
      if (!ink(index)) {
        continue;
      }
      const pixel = index / 4;
      const [x, y] = [pixel % width, Math.floor(pixel / width)];
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
    }
    return right < 0
      ? null
      : { x: left, y: top, width: right - left + 1, height: bottom - top + 1 };
  };
  const visible = (index: number) =>
    (pixels[index + 3] ?? 0) > MARGIN_MAX_ALPHA;
  // Pixels arrive premultiplied: a channel at its alpha is full white.
  const coloured = (index: number) => {
    const alpha = pixels[index + 3] ?? 0;
    return (
      alpha > MARGIN_MAX_ALPHA &&
      [0, 1, 2].some(
        (channel) =>
          ((pixels[index + channel] ?? 0) * 255) / alpha < MARGIN_MIN_CHANNEL,
      )
    );
  };
  return bounds(coloured) ?? bounds(visible);
};

const zoomToFill = ({ width, height }: Region) =>
  Math.min(
    SELLER_LOGO_PIXEL_BOX.height / height,
    SELLER_LOGO_PIXEL_BOX.width / width,
  );

/**
 * Renders the `region` of a drawing (user units) to fill the pixel box. The
 * renderer crops to the region before drawing, so the work is bounded by the
 * box, not by the drawing's canvas.
 */
const renderRegion = (
  svg: Uint8Array | string,
  font: RendererFont | undefined,
  region: Region,
) => {
  const renderer = new Resvg(svg, {
    ...(font === undefined ? {} : { font }),
    fitTo: { mode: "zoom", value: zoomToFill(region) },
  });
  try {
    const crop = renderer.getBBox();
    if (crop !== undefined) {
      crop.x = region.x;
      crop.y = region.y;
      crop.width = region.width;
      crop.height = region.height;
      renderer.cropByBBox(crop);
      crop.free();
    }
    const image = renderer.render();
    try {
      return {
        png: image.asPng(),
        pixels: new Uint8Array(image.pixels),
        widthPx: image.width,
        heightPx: image.height,
      };
    } finally {
      image.free();
    }
  } finally {
    renderer.free();
  }
};

/**
 * Draws a logo trimmed to its ink, filling the stored pixel box: first its
 * drawn bounds, then, when those hold margins (a white backdrop, a padded
 * canvas), only the ink inside them, drawn again at full resolution. Null
 * when it draws no visible pixel.
 */
// Each render measures the ink at a finer scale than the one before; three
// settle its edges to within a pixel of the stored box.
const TRIM_RENDERS = 3;

const drawTrimmed = (
  svg: Uint8Array | string,
  font: RendererFont | undefined,
  drawn: Region,
): RasterizedLogo | null => {
  let region = drawn;
  let rendered = renderRegion(svg, font, region);
  for (let round = 1; round < TRIM_RENDERS; round += 1) {
    const ink = inkRegion({ pixels: rendered.pixels, width: rendered.widthPx });
    if (ink === null) {
      return null;
    }
    if (ink.width === rendered.widthPx && ink.height === rendered.heightPx) {
      break;
    }
    const scale = zoomToFill(region);
    region = {
      x: region.x + ink.x / scale,
      y: region.y + ink.y / scale,
      width: ink.width / scale,
      height: ink.height / scale,
    };
    rendered = renderRegion(svg, font, region);
  }
  const { png, widthPx, heightPx } = rendered;
  return { png, widthPx, heightPx };
};

const renderParsed = (
  svg: Uint8Array,
  font: RendererFont,
  measured: InstanceType<typeof Resvg>,
): Result<RasterizedLogo, SellerLogoInvalidError> => {
  try {
    if (measured.imagesToResolve().length > 0) {
      return Result.err(
        new SellerLogoInvalidError({
          reason: SELLER_LOGO_INVALID_REASON.externalReference,
          message:
            "The SVG logo links to an outside image; embed the image in the SVG or upload a PNG.",
        }),
      );
    }
    const bbox = measured.getBBox();
    const drawn =
      bbox === undefined
        ? null
        : { x: bbox.x, y: bbox.y, width: bbox.width, height: bbox.height };
    bbox?.free();
    const logo =
      drawn === null || drawn.width <= 0 || drawn.height <= 0
        ? null
        : drawTrimmed(svg, font, drawn);
    return logo === null
      ? Result.err(
          new SellerLogoInvalidError({
            reason: SELLER_LOGO_INVALID_REASON.emptyDrawing,
            message: "The SVG logo draws nothing.",
          }),
        )
      : Result.ok(logo);
  } finally {
    measured.free();
  }
};

/**
 * Renders an SVG logo to PNG at the stored resolution, trimmed to its ink so
 * no backdrop or padding shrinks the printed mark. The renderer reads no
 * file or network resource: text uses the bundled face, and a reference to
 * an outside image is refused rather than dropped from the drawing.
 */
export const rasterizeSvgLogo = async (
  svg: Uint8Array,
): Promise<Result<RasterizedLogo, SellerLogoInvalidError>> => {
  await initialize();
  const font = { fontBuffers: await fontBuffers(), defaultFontFamily: "Inter" };
  // The renderer throws on markup it cannot parse; that is the boundary.
  const parsed = Result.try(() => new Resvg(svg, { font }));
  if (parsed.isErr()) {
    return Result.err(
      new SellerLogoInvalidError({
        reason: SELLER_LOGO_INVALID_REASON.unreadableSvg,
        message: "The SVG logo could not be read.",
      }),
    );
  }
  // Measuring and rendering also run in the renderer and throw on input it
  // cannot draw (a trap in the module, an embedded image it cannot decode):
  // one typed refusal, not a server error.
  const rendered = Result.try(() => renderParsed(svg, font, parsed.value));
  if (rendered.isErr()) {
    return Result.err(
      new SellerLogoInvalidError({
        reason: SELLER_LOGO_INVALID_REASON.unreadableSvg,
        message: "The SVG logo could not be drawn.",
      }),
    );
  }
  return rendered.value;
};

const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

type RasterLogoInput = {
  bytes: Uint8Array;
  mimeType: "image/png" | "image/jpeg";
  /** The intrinsic size its header states, already bounded by the caller. */
  widthPx: number;
  heightPx: number;
};

/**
 * Redraws a PNG or JPEG as a PNG trimmed to its ink and filling the stored
 * pixel box, with the renderer an SVG logo goes through, so every stored
 * logo has one format and a bounded size whatever was uploaded. An image
 * whose data is cut short or corrupt draws no pixel and is refused here
 * rather than at every export.
 */
export const rasterizeRasterLogo = async ({
  bytes,
  mimeType,
  widthPx,
  heightPx,
}: RasterLogoInput): Promise<
  Result<RasterizedLogo, SellerLogoInvalidError>
> => {
  await initialize();
  // Laid out at its fitted size, at least a pixel on each side, so a raster
  // a pixel high still draws; a trim zooms back into the source's pixels.
  const zoom = zoomToFill({ x: 0, y: 0, width: widthPx, height: heightPx });
  const width = Math.max(1, Math.round(widthPx * zoom));
  const height = Math.max(1, Math.round(heightPx * zoom));
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><image width="${width}" height="${height}" preserveAspectRatio="none" href="data:${mimeType};base64,${base64(bytes)}"/></svg>`;
  const drawn = Result.try(() =>
    drawTrimmed(svg, undefined, { x: 0, y: 0, width, height }),
  );
  if (drawn.isErr() || drawn.value === null) {
    return Result.err(
      new SellerLogoInvalidError({
        reason: SELLER_LOGO_INVALID_REASON.unreadableImage,
        message: "The logo image could not be read.",
      }),
    );
  }
  return Result.ok(drawn.value);
};
