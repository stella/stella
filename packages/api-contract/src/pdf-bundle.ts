export const BUNDLE_LIMITS = {
  minFiles: 1,
  files: 100,
  outputBytes: 128 * 1024 * 1024,
  bytes: 100 * 1024 * 1024,
  pages: 2000,
  title: 160,
  subtitle: 320,
  prefix: 64,
  start: 999_999_999,
  digits: 12,
  minSize: 6,
  maxSize: 36,
  minMargin: 4,
  maxMargin: 144,
} as const;

export const BUNDLE_FONTS = ["Helvetica", "Times-Roman", "Courier"] as const;
export const BUNDLE_POSITIONS = [
  "top-left",
  "top-center",
  "top-right",
  "bottom-left",
  "bottom-center",
  "bottom-right",
] as const;
