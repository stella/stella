/**
 * How `LeavesAppMark` draws its arrow, on the web and on the phone. Lucide's
 * diagonal arrow spans 10 of 24 units where the straight one spans 14, so it
 * reads smaller beside it. A tighter view box draws it at 12, which looks as
 * large, and the stroke is scaled back to the line every icon has.
 */
export const LEAVES_APP_DRAWING = {
  strokeWidth: (2 * 20) / 24,
  viewBox: "2 2 20 20",
} as const;
