// The field's classes, with no React or Base UI: the field (./field.tsx)
// renders them, and a loading view draws a field's face
// (./control-face.tsx) from the same classes, so a field's column in a
// pending view and the field that replaces it share one box.

/**
 * How a field lays out its parts: `stack` puts the caption over the control
 * over its quiet lines (the field's column), `inline` a checkbox or switch
 * beside its caption.
 */
export type FieldLayout = "stack" | "inline";

/**
 * How close a field sets its parts: `snug` a step closer (a checkbox row
 * over its line).
 */
export type FieldDensity = "default" | "snug";

const FIELD_LAYOUT_CLASS_NAME = {
  stack: "flex-col items-start",
  inline: "flex-row items-center",
} as const satisfies Record<FieldLayout, string>;

const FIELD_DENSITY_CLASS_NAME = {
  default: "gap-2",
  snug: "gap-1",
} as const satisfies Record<FieldDensity, string>;

type FieldClassOptions = {
  layout?: FieldLayout | undefined;
  density?: FieldDensity | undefined;
};

/** A field's box: its caption, its control and its quiet lines. */
export const fieldBoxClassName = ({
  layout = "stack",
  density = "default",
}: FieldClassOptions): string =>
  `flex ${FIELD_LAYOUT_CLASS_NAME[layout]} ${FIELD_DENSITY_CLASS_NAME[density]}`;

/** A field's quiet line under its control. */
export const FIELD_DESCRIPTION_CLASS_NAME = "text-muted-foreground text-xs";
