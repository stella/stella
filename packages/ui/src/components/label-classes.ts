// The label's classes, with no React or Base UI: the label (./label.tsx)
// renders them, and a loading view draws a label's face
// (./control-face.tsx) from the same classes, so the caption in a pending
// view and the label that replaces it share one line box.

import { MENU_ROW_CLASS_NAME } from "../lib/list-row-metric";

/**
 * - `default`: the caption above or beside a control.
 * - `choice`: one row of a list of choices, wrapping its radio or checkbox so
 *   the whole row picks it; it highlights on hover and rings while the
 *   control inside has keyboard focus.
 * - `choice-row`: a `choice` at a menu list's density (`MENU_ROW_CLASS_NAME`,
 *   which `Button size="row"` shares), for a filter list of checkboxes that
 *   sits among menu rows.
 * - `choice-card`: a bordered card wrapping its radio, for choices that carry
 *   a description. The chosen card takes a two-pixel blue border, drawn over
 *   its own so nothing moves; keyboard focus rings outside it, with a gap.
 * - `muted`: a quiet caption in small type, for a filter bar or a dense side
 *   form where the controls, not their names, carry the eye.
 *
 * The choice variants dim and stop inviting a click while their control is
 * disabled.
 */
export const LABEL_VARIANT_CLASS_NAME = {
  default:
    "text-foreground inline-flex items-center gap-2 text-base/4.5 font-medium sm:text-sm/4",
  choice:
    "hover:bg-muted/60 has-focus-visible:ring-ring flex min-h-11 cursor-pointer items-center gap-2 rounded-sm px-1 py-1.5 text-sm has-focus-visible:ring-2 has-disabled:cursor-not-allowed has-disabled:opacity-64",
  "choice-row": `${MENU_ROW_CLASS_NAME} hover:bg-accent has-focus-visible:ring-ring flex cursor-pointer items-center rounded-sm has-focus-visible:ring-2 has-disabled:cursor-not-allowed has-disabled:opacity-64`,
  "choice-card":
    "has-checked:bg-muted/50 has-focus-visible:ring-ring has-focus-visible:ring-offset-background relative flex min-h-11 cursor-pointer items-start gap-3 rounded-md border p-3 has-checked:after:pointer-events-none has-checked:after:absolute has-checked:after:-inset-px has-checked:after:rounded-[inherit] has-checked:after:border-2 has-checked:after:border-(--choice-border) has-focus-visible:ring-2 has-focus-visible:ring-offset-2 has-disabled:cursor-not-allowed has-disabled:opacity-50",
  muted:
    "text-muted-foreground inline-flex items-center gap-2 text-xs/4 font-medium",
} as const;

export type LabelVariant = keyof typeof LABEL_VARIANT_CLASS_NAME;
