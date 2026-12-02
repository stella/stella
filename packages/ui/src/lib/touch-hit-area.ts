/**
 * Widens a control's hit area to 44×44 px on a touch screen (WCAG 2.5.5)
 * with an `::after` layer, centred on the control explicitly. Left to its
 * static position, the layer starts after the control's inline-start
 * padding, so on a start-aligned row (a full-width menu or inspector row) it
 * pokes past the control's end and makes the surrounding panel scroll
 * sideways on a phone. The control must be positioned (`relative` or
 * `absolute`) so the layer centres on it.
 *
 * The inline axis is centred from the start edge and translated back towards
 * it in either direction. A caller that also stretches the layer with
 * `after:inset-0` keeps a layer over its box: the start inset wins, the end
 * inset is the overconstrained one the browser drops, and the translation
 * undoes the half offset.
 */
export const TOUCH_HIT_AREA_CLASS_NAME =
  "pointer-coarse:after:absolute pointer-coarse:after:start-1/2 pointer-coarse:after:top-1/2 pointer-coarse:after:size-full pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 pointer-coarse:after:-translate-x-1/2 pointer-coarse:rtl:after:translate-x-1/2 pointer-coarse:after:-translate-y-1/2";
