/** Drop the characters XML 1.0 cannot carry, unpaired surrogates included. */
export const stripInvalidXmlChars = (value: string): string =>
  value.replace(/[^\t\n\r\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, "");

/**
 * `value` as XML character data, for element content or a quoted attribute:
 * what XML cannot carry is dropped and the rest is escaped.
 */
export const toXmlText = (value: string): string =>
  stripInvalidXmlChars(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
