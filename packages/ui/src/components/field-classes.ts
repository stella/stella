// The field's and the form's classes, with no React or Base UI: the field
// (./field.tsx) and the form (./form.tsx) render them, and a loading view
// draws a field's face and a form's box (./control-face.tsx) from the same
// classes, so a pending view and the controls that replace it share one box.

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

/** How a form lays out its children. */
type FormLayout =
  // Fields stacked one above the other, actions last.
  | "stack"
  // Side by side: a field and its submit button on one line (add a term,
  // create a list), wrapping onto the next line when the width runs out.
  | "inline"
  // Sections that carry their own padding and borders: a dialog's or sheet's
  // header, panel and footer, or a scrolling body over a pinned action row.
  // The form adds no space between them and lets them shrink, so the body
  // scrolls instead of the surface.
  | "sections";

/** Space between a stacked or inline form's fields and its actions. */
type FormDensity =
  | "default"
  // Fields that belong together as one small group (a sign-in code step, a
  // card's single setting).
  | "snug"
  // A one-line form or a short stack inside a card or popover.
  | "compact";

/**
 * A form's arrangement. `density` sets the space between the children, so
 * it applies to `stack` and `inline`; `sections` own their spacing.
 */
export type FormArrangement =
  | {
      layout?: Exclude<FormLayout, "sections"> | undefined;
      density?: FormDensity | undefined;
    }
  | { layout: "sections"; density?: never };

const FORM_LAYOUT_CLASS_NAME = {
  stack: "flex-col",
  inline: "flex-row flex-wrap items-center",
  sections: "min-h-0 flex-col",
} as const satisfies Record<FormLayout, string>;

const FORM_DENSITY_CLASS_NAME = {
  default: "gap-4",
  snug: "gap-3",
  compact: "gap-2",
} as const satisfies Record<FormDensity, string>;

/** A form's box: the classes `Form` and `FormFace` draw it with. */
export const formBoxClassName = (arrangement: FormArrangement): string =>
  arrangement.layout === "sections"
    ? `flex w-full ${FORM_LAYOUT_CLASS_NAME.sections}`
    : `flex w-full ${FORM_LAYOUT_CLASS_NAME[arrangement.layout ?? "stack"]} ${
        FORM_DENSITY_CLASS_NAME[arrangement.density ?? "default"]
      }`;
