// The toggle group's and the segmented icon toggle's classes, with no React
// or Base UI: the group (./toggle-group.tsx) and the segmented toggle
// (./segmented-icon-toggle.tsx) are built from them, and a loading view draws
// the segmented toggle's face (./control-face.tsx) from the same classes, so
// the face and the control that replaces it share one box.

import { cn } from "../lib/utils";
import {
  STRIP_ITEM_HEIGHT_CLASS,
  STRIP_PRESSED_CHIP_CLASS,
  STRIP_WELL_CLASS,
} from "./strip-look-classes";

/** The group's tray around its items. */
export const TOGGLE_GROUP_CLASS_NAME =
  "border-border bg-muted-subtle inline-flex w-fit shrink-0 items-center gap-0.5 rounded-lg border p-0.5 data-[orientation=vertical]:flex-col data-[orientation=vertical]:items-stretch";

/** The chosen item: lifted onto the background, distinct from hover. */
export const TOGGLE_GROUP_ITEM_CLASS_NAME =
  "data-pressed:bg-background data-pressed:text-foreground";

/**
 * How a group looks: `tray` is the outlined tray of a view control; `strip`
 * is the grey strip of a filter over a list, with the look of a `sm` tab
 * strip (./strip-look-classes.ts), so it is as tall as the `sm` search field and a
 * loading view can draw it with `TabsFace`.
 */
export type ToggleGroupAppearance = "strip" | "tray";

export const TOGGLE_GROUP_APPEARANCE_CLASS_NAMES = {
  strip: `${STRIP_WELL_CLASS} border-0`,
  tray: "",
} as const satisfies Record<ToggleGroupAppearance, string>;

export const TOGGLE_GROUP_ITEM_APPEARANCE_CLASS_NAMES = {
  strip: `${STRIP_ITEM_HEIGHT_CLASS} ${STRIP_PRESSED_CHIP_CLASS} text-foreground-label data-pressed:inset-ring-0`,
  tray: "",
} as const satisfies Record<ToggleGroupAppearance, string>;

/** A segmented icon toggle's sizes (./segmented-icon-toggle.tsx). */
export type SegmentedIconToggleSize = "compact" | "touch";

/** The segmented toggle's tray, over the group's. */
export const segmentedIconToggleClassName = (
  size: SegmentedIconToggleSize,
): string =>
  cn(
    "rounded-md",
    size === "touch" ? "h-7 [@media(any-pointer:coarse)]:h-12" : "h-7",
  );

/** One icon item of the segmented toggle, over an `icon-xs` muted button. */
export const segmentedIconToggleItemClassName = (
  size: SegmentedIconToggleSize,
): string =>
  cn(
    "h-6 w-7 rounded-sm sm:h-6",
    size === "touch" &&
      "[@media(any-pointer:coarse)]:h-11 [@media(any-pointer:coarse)]:w-11",
  );

/** The glyph inside a segmented toggle's item. */
export const SEGMENTED_ICON_TOGGLE_ICON_CLASS_NAME = "size-3.5";
