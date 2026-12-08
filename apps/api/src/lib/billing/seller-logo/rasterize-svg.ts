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
    if (bbox === undefined || bbox.width <= 0 || bbox.height <= 0) {
      bbox?.free();
      return Result.err(
        new SellerLogoInvalidError({
          reason: SELLER_LOGO_INVALID_REASON.emptyDrawing,
          message: "The SVG logo draws nothing.",
        }),
      );
    }
    const zoom = Math.min(
      SELLER_LOGO_PIXEL_BOX.height / bbox.height,
      SELLER_LOGO_PIXEL_BOX.width / bbox.width,
    );
    bbox.free();
    const renderer = new Resvg(svg, {
      font,
      fitTo: { mode: "zoom", value: zoom },
    });
    try {
      const scaled = renderer.getBBox();
      if (scaled !== undefined) {
        renderer.cropByBBox(scaled);
        scaled.free();
      }
      const image = renderer.render();
      try {
        return Result.ok({
          png: image.asPng(),
          widthPx: image.width,
          heightPx: image.height,
        });
      } finally {
        image.free();
      }
    } finally {
      renderer.free();
    }
  } finally {
    measured.free();
  }
};

/**
 * Renders an SVG logo to PNG at the printed size's resolution, trimmed to its
 * drawn content so it sits on the header's baseline. The renderer reads no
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
 * Redraws a PNG or JPEG as a PNG filling the printed box at print
 * resolution, with the renderer an SVG logo goes through, so every stored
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
  const zoom = Math.min(
    SELLER_LOGO_PIXEL_BOX.height / heightPx,
    SELLER_LOGO_PIXEL_BOX.width / widthPx,
  );
  const width = Math.max(1, Math.round(widthPx * zoom));
  const height = Math.max(1, Math.round(heightPx * zoom));
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><image width="${width}" height="${height}" preserveAspectRatio="none" href="data:${mimeType};base64,${base64(bytes)}"/></svg>`;
  const drawn = Result.try(() => {
    const renderer = new Resvg(svg);
    try {
      const image = renderer.render();
      try {
        // RGBA: an image that decoded draws at least one pixel with alpha.
        const visible = image.pixels.some(
          (value, index) => index % 4 === 3 && value > 0,
        );
        return visible
          ? { png: image.asPng(), widthPx: image.width, heightPx: image.height }
          : null;
      } finally {
        image.free();
      }
    } finally {
      renderer.free();
    }
  });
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
