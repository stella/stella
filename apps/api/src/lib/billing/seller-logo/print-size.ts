/**
 * How large a seller's logo prints in the invoice header, and the resolution
 * its stored image carries. A logo prints at a size set by its proportions
 * (`sellerLogoPrintSize`), at most `maxHeightMm` tall and `maxWidthMm` wide;
 * the stored image fills that box at `dpi`, so every printed size has the
 * pixels it needs.
 */
export const SELLER_LOGO_PRINT = {
  /** The inked area a logo prints at, so marks of any shape weigh alike. */
  areaMm2: 300,
  minHeightMm: 7.5,
  maxHeightMm: 13,
  maxWidthMm: 55,
  dpi: 600,
} as const;

const MM_PER_INCH = 25.4;

const pixelsAtPrintResolution = (mm: number) =>
  Math.ceil((mm / MM_PER_INCH) * SELLER_LOGO_PRINT.dpi);

/** The pixel box a stored logo fills: its largest printed box. */
export const SELLER_LOGO_PIXEL_BOX = {
  height: pixelsAtPrintResolution(SELLER_LOGO_PRINT.maxHeightMm),
  width: pixelsAtPrintResolution(SELLER_LOGO_PRINT.maxWidthMm),
} as const;

type LogoPixels = { widthPx: number; heightPx: number };

/**
 * The printed size of a stored logo: the height that gives it the constant
 * inked area, kept between the minimum and maximum height, then narrowed to
 * the maximum width. A square mark prints taller than a long wordmark, so
 * both read at a similar weight.
 */
export const sellerLogoPrintSize = ({ widthPx, heightPx }: LogoPixels) => {
  const ratio = widthPx / heightPx;
  const { areaMm2, minHeightMm, maxHeightMm, maxWidthMm } = SELLER_LOGO_PRINT;
  const heightMm = Math.min(
    maxHeightMm,
    Math.max(minHeightMm, Math.sqrt(areaMm2 / ratio)),
  );
  return heightMm * ratio <= maxWidthMm
    ? { widthMm: heightMm * ratio, heightMm }
    : { widthMm: maxWidthMm, heightMm: maxWidthMm / ratio };
};

/**
 * The largest raster logo accepted, per side: several times the pixels the
 * printed box needs, and a bound on the one decode that redraws it at print
 * size on upload.
 */
export const SELLER_LOGO_MAX_RASTER_SIDE_PX = 6000;
