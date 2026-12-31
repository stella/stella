import "./chip-scale.css";

import { TOUCH_TARGET_CLASS } from "@stll/ui/touch-target";
import { cn } from "@stll/ui/utils";

/**
 * - `row`: fixed 20px chips in a row of controls (attachment trays, context
 *   lines, panels) so siblings share one height regardless of container text.
 * - `text`: `em`-scaled chips in running text (messages, answers, composers,
 *   comments) so the surrounding sentence sets size and weight.
 */
export type ChipScale = "row" | "text";

// Single-line labels have the same normal leading as TruncatedText. At
// text-xs the 18px line fits the 20px surface with a border on each side.
export const CHIP_HEIGHT_CLASS = {
  row: "h-5 leading-normal",
  text: "h-(--chip-text-height)",
} as const satisfies Record<ChipScale, string>;

// Non-truncating text pills (anonymized values) may wrap onto multiple lines.
export const CHIP_WRAP_HEIGHT_CLASS = "min-h-(--chip-text-height)";

export const CHIP_ICON_CLASS = {
  row: "size-3 shrink-0",
  text: "size-[0.8em] shrink-0",
} as const satisfies Record<ChipScale, string>;

export const CHIP_TILE_CLASS = {
  row: "size-4 shrink-0",
  text: "size-[1.05em] shrink-0",
} as const satisfies Record<ChipScale, string>;

export const CHIP_PILL_CLASS = {
  row: cn("gap-0.5 rounded-sm px-1 text-xs font-medium", CHIP_HEIGHT_CLASS.row),
  text: CHIP_HEIGHT_CLASS.text,
} as const satisfies Record<ChipScale, string>;

// 16em matches 14rem at text-sm (14px) while keeping the same character budget
// at text-base and text-xl; 1ch leaves room for the space and caret after it.
export const CHIP_PILL_MAX_WIDTH_CLASS = {
  row: "max-w-[min(14rem,calc(100%-1ch))]",
  text: "max-w-[min(16em,calc(100%-1ch))]",
} as const satisfies Record<ChipScale, string>;

// A skill's name says what the message asks for, so in running text it takes
// the line, up to a length no real name reaches. A sent bubble hugs its text:
// a cap below 100% there would cut the name that gave the bubble its width.
// Only a field, where the caret follows the chip, keeps 1ch free.
export const CHIP_SKILL_MAX_WIDTH_CLASS = {
  field: "max-w-[min(32em,calc(100%-1ch))]",
  text: "max-w-[min(32em,100%)]",
} as const;

// Under a coarse pointer the 8px gap puts two action centres 24px apart
// (WCAG 2.5.8 spacing) so their 2px touch targets never overlap.
export const CHIP_ATTACHMENT_CLASS = {
  row: cn(
    "gap-1 rounded-md px-1.5 text-xs pointer-coarse:gap-2",
    CHIP_HEIGHT_CLASS.row,
  ),
  text: cn("pointer-coarse:gap-2", CHIP_HEIGHT_CLASS.text),
} as const satisfies Record<ChipScale, string>;

export const CHIP_ATTACHMENT_ACTION_CLASS = {
  row: "size-4 shrink-0",
  text: "size-[1.15em] shrink-0",
} as const satisfies Record<ChipScale, string>;

export const CHIP_ATTACHMENT_TITLE_MAX_WIDTH_CLASS = {
  row: "max-w-40",
  text: "max-w-[16em]",
} as const satisfies Record<ChipScale, string>;

// Coarse-pointer touch reach for non-Button controls on a chip (`Button`
// already draws `TOUCH_TARGET_CLASS`). Static chips take no target.
export const CHIP_TOUCH_TARGET_CLASS = cn("relative", TOUCH_TARGET_CLASS);

// Keeps an in-text interactive chip's line at least 24px tall under a coarse
// pointer so adjacent lines' touch targets do not overlap.
export const CHIP_LINE_CLEARANCE_CLASS = "pointer-coarse:my-0.5";
