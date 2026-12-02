import { cn } from "@stll/ui/utils";

/**
 * The one size scale every chip draws with: the attachment chips of each
 * composer (pasted or quoted text, a file, an image, a slash command) and the
 * reference pills (a case, a document, an entity, a skill). A chip kind picks
 * its icon and label and never its own height, so a quotation sits at the
 * same size as the screenshot or case number beside it.
 */
// One height under every pointer: a chip is a label in a line of text or a
// row of chips, so it never grows to a finger's size; its controls do, below.
export const CHIP_HEIGHT_CLASS = "h-5";

export const CHIP_ICON_CLASS = "size-3 shrink-0";

/**
 * The touch target of a control in or on a chip (its title, an expand or
 * remove action, a pill that opens or hints). A coarse pointer gets a centred
 * pseudo-element at least 24px square (WCAG 2.5.8), so the target grows while
 * the chip's box, its row's height and its neighbours' places stay as they
 * are. A `min-h-11`/`min-w-11` on the control would draw a 44px chip instead
 * and, in a row that shrinks its chips, spill one over the next. A chip with
 * no control (a static label) takes no target at all.
 *
 * Targets never overlap, so a tap always reaches the control under it: the
 * target stops at 24px because chip controls sit closer than a finger's 44px.
 * Two 16px actions need 24px between their centres, which `CHIP_GAP_CLASS`
 * gives them; rows of chips wrap at least 4px apart, more than the 2px a
 * target reaches past a 20px chip; and a pill in a line of text keeps its line
 * 24px tall (`CHIP_LINE_CLEARANCE_CLASS`), so the lines above and below it
 * stay clear.
 *
 * The target is anchored by its physical top and left and translated back by
 * half its size. `inset-1/2` would set `right` too, which wins over `left` in
 * a right-to-left line and pushes the target off the control.
 */
export const CHIP_TOUCH_TARGET_CLASS =
  "relative pointer-coarse:after:absolute pointer-coarse:after:top-1/2 pointer-coarse:after:left-1/2 pointer-coarse:after:size-full pointer-coarse:after:min-h-6 pointer-coarse:after:min-w-6 pointer-coarse:after:-translate-x-1/2 pointer-coarse:after:-translate-y-1/2";

/**
 * The space between the parts of a chip. Under a coarse pointer it widens to
 * 8px, which puts two 16px actions' centres 24px apart: their touch targets
 * meet at the midpoint and never overlap.
 */
export const CHIP_GAP_CLASS = "gap-1 pointer-coarse:gap-2";

/**
 * A pill in a line of text holds the line at least 24px tall under a coarse
 * pointer, so its touch target ends where the next line's begins.
 */
export const CHIP_LINE_CLEARANCE_CLASS = "pointer-coarse:my-0.5";

/** An action inside a chip (expand, remove) fits within the chip's height. */
export const CHIP_ACTION_CLASS = cn(
  "hover:bg-accent focus-visible:outline-ring inline-flex size-4 shrink-0 items-center justify-center rounded-sm focus-visible:outline-2",
  CHIP_TOUCH_TARGET_CLASS,
);
