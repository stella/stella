import { readerFontPreloadLinks } from "@stll/decision-reader/reader-font-preloads";

/** A document page's head, with the font its text is set in asked for first. */
export const withReaderFonts = <Head extends { links: readonly object[] }>(
  head: Head,
) => ({
  ...head,
  links: [...readerFontPreloadLinks(), ...head.links],
});
