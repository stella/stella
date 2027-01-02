import { Result } from "better-result";

import { THEME_COLOR } from "../routes/-root-head";

const ACTIVE_THEME_COLOR_ATTRIBUTE = "data-active-theme-color";

/**
 * A computed colour as an `rgb()` the meta element accepts everywhere.
 * `getComputedStyle` keeps a `color-mix()` result in its own colour space
 * (`color(srgb …)`); painting one pixel resolves any syntax to sRGB bytes.
 * A browser may refuse the canvas or reading it back: the page then goes
 * without a tint.
 */
const toRgb = (cssColor: string): string | null =>
  Result.try(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    // Painted by the processor: some browsers let no page read back a canvas
    // that the graphics card paints.
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (context === null) {
      return null;
    }
    context.fillStyle = cssColor;
    context.fillRect(0, 0, 1, 1);
    const { data } = context.getImageData(0, 0, 1, 1);
    // A body that shows what lies under it names no colour; its pixel would
    // read as black. The head's own light and dark colours then hold.
    return data[3] === 0 ? null : `rgb(${data.subarray(0, 3).join(" ")})`;
  }).unwrapOr(null);

/** Publish the painted page background as the active browser chrome colour. */
export const syncThemeColorMeta = (): void => {
  const color = toRgb(getComputedStyle(document.body).backgroundColor);
  if (color === null) {
    return;
  }
  let meta = document.head.querySelector<HTMLMetaElement>(
    `meta[${ACTIVE_THEME_COLOR_ATTRIBUTE}]`,
  );
  if (meta === null) {
    meta = document.createElement("meta");
    meta.name = THEME_COLOR;
    meta.setAttribute(ACTIVE_THEME_COLOR_ATTRIBUTE, "");
    document.head.prepend(meta);
  }
  meta.content = color;
};
