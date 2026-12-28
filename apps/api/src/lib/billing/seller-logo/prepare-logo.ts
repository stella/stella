import { Result } from "better-result";

import { SELLER_LOGO_INVALID_REASON } from "@stll/api-contract/seller-logo";
import type { SellerLogoFormat } from "@stll/api-contract/seller-logo";
import { readImageHeader } from "@stll/pdf-engine/image-header";

import type { ScannedFile } from "@/api/lib/file-scan/scanned-file";

import { SellerLogoInvalidError } from "./errors";
import { SELLER_LOGO_MAX_RASTER_SIDE_PX } from "./print-size";
import { rasterizeRasterLogo, rasterizeSvgLogo } from "./rasterize-svg";
import type { RasterizedLogo } from "./rasterize-svg";

export type PreparedSellerLogo = {
  format: SellerLogoFormat;
  bytes: Uint8Array;
};

const redrawRaster = async (
  bytes: Uint8Array,
  mimeType: "image/png" | "image/jpeg",
): Promise<Result<RasterizedLogo, SellerLogoInvalidError>> => {
  const header = readImageHeader(bytes, mimeType);
  if (header === null || header.width <= 0 || header.height <= 0) {
    return Result.err(
      new SellerLogoInvalidError({
        reason: SELLER_LOGO_INVALID_REASON.unreadableImage,
        message: "The logo image could not be read.",
      }),
    );
  }
  if (
    header.width > SELLER_LOGO_MAX_RASTER_SIDE_PX ||
    header.height > SELLER_LOGO_MAX_RASTER_SIDE_PX
  ) {
    return Result.err(
      new SellerLogoInvalidError({
        reason: SELLER_LOGO_INVALID_REASON.oversizedImage,
        message: `The logo image is larger than ${SELLER_LOGO_MAX_RASTER_SIDE_PX} pixels on a side.`,
      }),
    );
  }
  // Decoded only once its size is bounded.
  return await rasterizeRasterLogo({
    bytes,
    mimeType,
    widthPx: header.width,
    heightPx: header.height,
  });
};

const drawLogo = async ({
  bytes,
  mimeType,
}: ScannedFile): Promise<Result<RasterizedLogo, SellerLogoInvalidError>> => {
  switch (mimeType) {
    case "image/svg+xml":
      return await rasterizeSvgLogo(new Uint8Array(bytes));
    case "image/png":
    case "image/jpeg":
      return await redrawRaster(new Uint8Array(bytes), mimeType);
    default:
      return Result.err(
        new SellerLogoInvalidError({
          reason: SELLER_LOGO_INVALID_REASON.unsupportedType,
          message: "A logo must be an SVG, PNG or JPEG image.",
        }),
      );
  }
};

/**
 * The image an issuer's invoices print, from a scanned upload: whatever the
 * upload's format, a PNG at the printed box's resolution, so no document
 * embeds SVG markup and no export decodes more pixels than it prints.
 */
export const prepareSellerLogo = async (
  file: ScannedFile,
): Promise<Result<PreparedSellerLogo, SellerLogoInvalidError>> =>
  (await drawLogo(file)).map(({ png }) => ({ format: "png", bytes: png }));
