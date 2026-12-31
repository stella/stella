/** Returns true when a 6-char hex is light enough to need a visible border. */
export const isLightHex = (hex: string): boolean => {
  if (hex.length !== 6) {
    return false;
  }
  const r = Number.parseInt(hex.slice(0, 2), 16);
  const g = Number.parseInt(hex.slice(2, 4), 16);
  const b = Number.parseInt(hex.slice(4, 6), 16);
  return (r * 299 + g * 587 + b * 114) / 1000 > 220;
};

export const checkIconColorClassNames = {
  dark: "text-(--color-white)",
  light: "text-(--color-black)",
} as const;

/** Check if a value looks like a 6-char hex (no CSS vars, no named colors). */
export const looksLikeHex = (v: string) => /^[0-9A-Fa-f]{6}$/u.test(v);
