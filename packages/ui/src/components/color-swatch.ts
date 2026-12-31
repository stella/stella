/** Check if a value looks like a 6-char hex (no CSS vars, no named colors). */
export const looksLikeHex = (v: string) => /^[0-9A-Fa-f]{6}$/u.test(v);

const HEX_DIGITS = "0123456789abcdef";

/** The channels of a 6-char hex, 0 to 255; black for anything else. */
export const hexToRgb = (hex: string) => {
  const digits = looksLikeHex(hex) ? hex.toLowerCase() : "000000";
  const channel = (at: number) =>
    HEX_DIGITS.indexOf(digits.charAt(at)) * 16 +
    HEX_DIGITS.indexOf(digits.charAt(at + 1));
  return { r: channel(0), g: channel(2), b: channel(4) };
};

/** Returns true when a 6-char hex is light enough to need a visible border. */
export const isLightHex = (hex: string): boolean => {
  const { r, g, b } = hexToRgb(hex);
  return (r * 299 + g * 587 + b * 114) / 1000 > 220;
};

export const checkIconColorClassNames = {
  dark: "text-(--color-white)",
  light: "text-(--color-black)",
} as const;
