import { panic } from "better-result";

const channel = (hex: string, index: number) => {
  const value = Number.parseInt(hex.slice(1 + index * 2, 3 + index * 2), 16);
  const unit = value / 255;
  return unit <= 0.04045 ? unit / 12.92 : ((unit + 0.055) / 1.055) ** 2.4;
};

/** WCAG relative luminance of an opaque `#rrggbb` (or `#rgb`) colour. */
const luminance = (color: string) => {
  const hex = color.replace(
    /^#(?<r>[\da-f])(?<g>[\da-f])(?<b>[\da-f])$/u,
    "#$<r>$<r>$<g>$<g>$<b>$<b>",
  );
  if (!/^#[\da-f]{6}$/u.test(hex)) {
    return panic(`Expected an opaque colour, got ${color}`);
  }
  return (
    0.2126 * channel(hex, 0) +
    0.7152 * channel(hex, 1) +
    0.0722 * channel(hex, 2)
  );
};

/** WCAG contrast ratio between two opaque colours, from 1 to 21. */
export const contrastRatio = (a: string, b: string): number => {
  const [lighter, darker] = [luminance(a), luminance(b)].toSorted(
    (x, y) => y - x,
  );
  return ((lighter ?? 0) + 0.05) / ((darker ?? 0) + 0.05);
};
