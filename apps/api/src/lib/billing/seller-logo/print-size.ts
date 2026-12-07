/**
 * How large a seller's logo prints in the invoice header, and the resolution
 * its stored image carries at that size. The template reads the same values
 * from the render data, so the stored pixels and the printed box agree.
 */
export const SELLER_LOGO_PRINT = {
  heightMm: 7.5,
  maxWidthMm: 55,
  dpi: 600,
} as const;

const MM_PER_INCH = 25.4;

const pixelsAtPrintResolution = (mm: number) =>
  Math.ceil((mm / MM_PER_INCH) * SELLER_LOGO_PRINT.dpi);

/** The pixel box a rendered SVG logo fills at its printed size. */
export const SELLER_LOGO_PIXEL_BOX = {
  height: pixelsAtPrintResolution(SELLER_LOGO_PRINT.heightMm),
  width: pixelsAtPrintResolution(SELLER_LOGO_PRINT.maxWidthMm),
} as const;

/**
 * The largest raster logo accepted, per side. A logo prints at most 55 mm
 * wide; this is several times the pixels that needs, and bounds what the PDF
 * renderer decodes on every export.
 */
export const SELLER_LOGO_MAX_RASTER_SIDE_PX = 6000;
