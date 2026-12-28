import { TOUCH_TARGET_CLASS } from "@stll/ui/touch-target";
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
// Single-line labels have the same normal leading as TruncatedText. At
// text-xs the 18px line fits the 20px surface with a border on each side.
export const CHIP_HEIGHT_CLASS = "h-5 leading-normal";

export const CHIP_ICON_CLASS = "size-3 shrink-0";

/**
 * The touch target of a control in or on a chip that is not a `Button` (a
 * link title, a pill that opens or hints): the shared coarse-pointer reach
 * (`TOUCH_TARGET_CLASS`), which every `Button` already draws, so the chip's
 * box, its row's height and its neighbours' places stay as they are. A chip
 * with no control (a static label) takes no target at all.
 *
 * Targets never overlap, so a tap always reaches the control under it. A
 * target reaches 2px past its control; two 16px actions keep 24px between
 * their centres (`CHIP_GAP_CLASS`, WCAG 2.5.8 spacing), rows of chips wrap at
 * least 4px apart, and a pill in a line of text keeps its line 24px tall
 * (`CHIP_LINE_CLEARANCE_CLASS`), so the lines above and below it stay clear.
 */
export const CHIP_TOUCH_TARGET_CLASS = cn("relative", TOUCH_TARGET_CLASS);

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
