// The view toolbar's filter controls, as the size, variant and classes of
// the button each one is: the controls (./view-toolbar.tsx) and their faces
// (./view-toolbar-shell.tsx) read them here, so the two share one box.

/** The bare "add a filter" button, a glyph alone. */
export const VIEW_FILTER_BUTTON = {
  size: "icon-xs",
  variant: "ghost",
} as const;

/** The glyph on the "add a filter" button. */
export const VIEW_FILTER_ICON_CLASS_NAME = "size-3.5";

/** The primary action inside any toolbar chip. */
export const VIEW_TOOLBAR_CHIP_ACTION = {
  className: "justify-start gap-1.5",
  size: "xs",
  variant: "ghost",
} as const;

/** The secondary action on a split chip. */
export const VIEW_TOOLBAR_CHIP_ICON_ACTION = {
  size: "icon-xs",
  variant: "ghost",
} as const;
