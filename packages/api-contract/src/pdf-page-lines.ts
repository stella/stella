/** Persist this with UTF-16 ranges. Marks stored before Darkline name it or
 * no version at all. Search text is never an anchor coordinate. */
export const PDF_OFFSET_VERSION = "libpdf-reading-utf16-v1";
/** Darkline searchPage lines, separated by one newline, in UTF-16 units. */
export const DARKLINE_OFFSET_VERSION = "darkline-utf16-v2";
export type PdfOffsetVersion =
  typeof PDF_OFFSET_VERSION | typeof DARKLINE_OFFSET_VERSION;

/** A glyph's box in PDF user space: origin bottom left, in points. */
export type PdfTextBox = {
  x: number;
  y: number;
  width: number;
  height: number;
};
