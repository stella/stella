import latinExtendedFont from "@fontsource-variable/source-serif-4/files/source-serif-4-latin-ext-wght-normal.woff2?url";
import latinFont from "@fontsource-variable/source-serif-4/files/source-serif-4-latin-wght-normal.woff2?url";

/**
 * The upright faces a reader's first paint sets its text in. The stylesheet
 * names them only once the text is laid out, so without a preload every load,
 * a cached one included, paints the fallback first and then swaps. The other
 * scripts and the italics stay with the stylesheet.
 */
export const readerFontPreloadLinks = () =>
  [latinFont, latinExtendedFont].map((href) => ({
    rel: "preload",
    as: "font",
    type: "font/woff2",
    href,
    // Fonts are fetched in CORS mode; without this the preload is not reused.
    crossOrigin: "anonymous" as const,
  }));
