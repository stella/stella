import { Result } from "better-result";

import { SELLER_LOGO_INVALID_REASON } from "@stll/api-contract/seller-logo";
import type {
  SellerLogoFormat,
  SellerLogoUploadMimeType,
} from "@stll/api-contract/seller-logo";

import type { ScannedFile } from "@/api/lib/file-scan/scanned-file";
import { readImageHeader } from "@/api/lib/files/image-header";

import { SellerLogoInvalidError } from "./errors";
import { SELLER_LOGO_MAX_RASTER_SIDE_PX } from "./print-size";
import { rasterDecodes, rasterizeSvgLogo } from "./rasterize-svg";

export type PreparedSellerLogo = {
  format: SellerLogoFormat;
  bytes: Uint8Array;
};

const RASTER_FORMAT = {
  "image/png": "png",
  "image/jpeg": "jpeg",
} as const satisfies Record<
  Exclude<SellerLogoUploadMimeType, "image/svg+xml">,
  SellerLogoFormat
>;

const checkRaster = async (
  bytes: Uint8Array,
  mimeType: keyof typeof RASTER_FORMAT,
): Promise<Result<PreparedSellerLogo, SellerLogoInvalidError>> => {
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
  if (!(await rasterDecodes(bytes, mimeType))) {
    return Result.err(
      new SellerLogoInvalidError({
        reason: SELLER_LOGO_INVALID_REASON.unreadableImage,
        message: "The logo image could not be read.",
      }),
    );
  }
  return Result.ok({ format: RASTER_FORMAT[mimeType], bytes });
};

/**
 * The image an issuer's invoices print, from a scanned upload: a PNG or JPEG
 * is kept as uploaded once its size is bounded and it decodes; an SVG
 * is rendered to PNG at print resolution, so no document embeds SVG markup.
 */
export const prepareSellerLogo = async (
  file: ScannedFile,
): Promise<Result<PreparedSellerLogo, SellerLogoInvalidError>> => {
  const bytes = new Uint8Array(file.bytes);
  switch (file.mimeType) {
    case "image/svg+xml": {
      const rendered = await rasterizeSvgLogo(bytes);
      return rendered.map(({ png }) => ({ format: "png", bytes: png }));
    }
    case "image/png":
    case "image/jpeg":
      return await checkRaster(bytes, file.mimeType);
    default:
      return Result.err(
        new SellerLogoInvalidError({
          reason: SELLER_LOGO_INVALID_REASON.unsupportedType,
          message: "A logo must be an SVG, PNG or JPEG image.",
        }),
      );
  }
};
