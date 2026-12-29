import "./chip-scale.css";

import { TOUCH_TARGET_CLASS } from "@stll/ui/touch-target";
import { cn } from "@stll/ui/utils";

/**
 * The two size scales every chip draws with:
 * - `row`: chips in a row of controls (attachments in a tray or sent message,
 *   context lines, panels). Fixed 20px height and 12px text so siblings share
 *   one height regardless of container font size.
 * - `text`: chips in running text (sent chat messages, answers, composers,
 *   comments). Sized in `em` from the surrounding text so a chip reads as part
 *   of its sentence at every heading or body size without inflating line height.
 */
export type ChipScale = "row" | "text";

// One height per scale under every pointer: a chip never grows to a finger's
// size; its controls carry the coarse-pointer reach below.
export const CHIP_HEIGHT_CLASS = {
  row: "h-5",
  text: "h-[1.35em]",
} as const satisfies Record<ChipScale, string>;

export const CHIP_ICON_CLASS = {
  row: "size-3 shrink-0",
  text: "size-[0.8em] shrink-0",
} as const satisfies Record<ChipScale, string>;

/**
 * Square tiles and avatars inside a chip (`SkillMark`, `UserIdentityAvatar`).
 * Row chips draw them at 16px inside the 20px box; text chips scale them in
 * `em` at the same proportion.
 */
export const CHIP_TILE_CLASS = {
  row: "size-4 shrink-0",
  text: "size-[1.05em] shrink-0",
} as const satisfies Record<ChipScale, string>;

/** Typography, radius, padding, gap and height of an inline pill at each scale. */
export const CHIP_PILL_CLASS = {
  row: cn("gap-0.5 rounded-sm px-1 text-xs font-medium", CHIP_HEIGHT_CLASS.row),
  text: cn("leading-none", CHIP_HEIGHT_CLASS.text),
} as const satisfies Record<ChipScale, string>;

/**
 * Line bound of a truncated pill: fixed 14rem in a control row, or 16em in
 * running text (matching 14rem at text-sm = 14px while preserving the same
 * character budget at text-base and text-xl). The 1ch margin keeps the space
 * and caret after the chip on the same line.
 */
export const CHIP_PILL_MAX_WIDTH_CLASS = {
  row: "max-w-[min(14rem,calc(100%-1ch))]",
  text: "max-w-[min(16em,calc(100%-1ch))]",
} as const satisfies Record<ChipScale, string>;

/**
 * Shell typography, radius, padding, gap and height of an attachment chip at
 * each scale. Under a coarse pointer the gap widens to 8px so two actions keep
 * 24px between their centres (WCAG 2.5.8 spacing) and never overlap.
 */
export const CHIP_ATTACHMENT_CLASS = {
  row: cn(
    "gap-1 rounded-md px-1.5 text-xs pointer-coarse:gap-2",
    CHIP_HEIGHT_CLASS.row,
  ),
  text: cn("leading-none pointer-coarse:gap-2", CHIP_HEIGHT_CLASS.text),
} as const satisfies Record<ChipScale, string>;

/** Action button size inside an attachment chip at each scale. */
export const CHIP_ATTACHMENT_ACTION_CLASS = {
  row: "size-4 shrink-0",
  text: "size-[1.15em] shrink-0",
} as const satisfies Record<ChipScale, string>;

/**
 * The touch target of a control in or on a chip that is not a `Button` (a
 * link title, a pill that opens or hints): the shared coarse-pointer reach
 * (`TOUCH_TARGET_CLASS`), which every `Button` already draws, so the chip's
 * box, its row's height and its neighbours' places stay as they are. A chip
 * with no control (a static label) takes no target at all.
 *
 * Targets never overlap, so a tap always reaches the control under it. A
 * target reaches 2px past its control; two 16px actions keep 24px between
 * their centres (WCAG 2.5.8 spacing), rows of chips wrap at least 4px apart,
 * and a pill in a line of text keeps its line 24px tall
 * (`CHIP_LINE_CLEARANCE_CLASS`), so the lines above and below it stay clear.
 */
export const CHIP_TOUCH_TARGET_CLASS = cn("relative", TOUCH_TARGET_CLASS);

/**
 * A pill in a line of text holds the line at least 24px tall under a coarse
 * pointer, so its touch target ends where the next line's begins.
 */
export const CHIP_LINE_CLEARANCE_CLASS = "pointer-coarse:my-0.5";
