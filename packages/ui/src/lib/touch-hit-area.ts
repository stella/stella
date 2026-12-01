/**
 * Widens a control's hit area to 44×44 px on a touch screen (WCAG 2.5.5)
 * with an `::after` layer, centred on the control explicitly. Left to its
 * static position, the layer starts after the control's inline-start
 * padding, so on a start-aligned row (a full-width menu or inspector row) it
 * pokes past the control's end and makes the surrounding panel scroll
 * sideways on a phone. The control must be positioned (`relative` or
 * `absolute`) so the layer centres on it.
 */
export const TOUCH_HIT_AREA_CLASS_NAME =
  "pointer-coarse:after:absolute pointer-coarse:after:top-1/2 pointer-coarse:after:left-1/2 pointer-coarse:after:size-full pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 pointer-coarse:after:-translate-x-1/2 pointer-coarse:after:-translate-y-1/2";
