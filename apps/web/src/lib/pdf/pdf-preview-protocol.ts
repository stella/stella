export type PreviewRequest = { file: Blob; widthPx: number };
export type PreviewResponse =
  | { status: "drawn"; width: number; height: number; pixels: Uint8Array }
  | {
      status: "error";
      code: "LOAD_FAILED" | "NO_RENDERABLE_PAGES" | "PASSWORD_REQUIRED";
    };

/** A tall page fills the card's width and is clipped at the bottom. */
export const previewSize = (
  widthPx: number,
  width: number,
  height: number,
) => ({
  width: widthPx,
  height: Math.max(
    1,
    Math.min(Math.round((widthPx * height) / width), 4 * widthPx),
  ),
});
