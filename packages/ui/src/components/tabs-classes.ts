// The tab strip's classes, with no React or Base UI: the tabs (./tabs.tsx)
// render them, and a loading view draws a strip's face (./control-face.tsx)
// from the same classes, so the strip in a pending view and the tabs that
// replace it share one box.

import {
  STRIP_CHIP_CLASS,
  STRIP_ITEM_HEIGHT_CLASS,
  STRIP_WELL_CLASS,
} from "./strip-look-classes";

/** The strip's layout, for every variant. */
export const TABS_LIST_BASE_CLASS =
  "text-muted-foreground relative z-0 flex w-fit max-w-full items-center justify-center-safe gap-x-0.5";

/** The `default` strip's well. */
export const TABS_LIST_DEFAULT_CLASS = STRIP_WELL_CLASS;

/** One tab's box, type and states, at every size. */
export const TABS_TAB_CLASS =
  "hover:text-foreground focus-visible:ring-ring data-active:text-foreground relative flex shrink-0 grow cursor-pointer items-center justify-center gap-1.5 rounded-md border border-transparent font-medium whitespace-nowrap outline-none select-none focus-visible:ring-2 focus-visible:ring-inset data-disabled:pointer-events-none data-disabled:opacity-64 data-[orientation=vertical]:w-full data-[orientation=vertical]:justify-start [&_svg]:pointer-events-none [&_svg]:-mx-0.5 [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4.5 sm:[&_svg:not([class*='size-'])]:size-4";

export type TabsSize = "default" | "sm";

/**
 * A tab's height, padding and type per size. `sm` sits in a toolbar row
 * beside the `xs` buttons and the `sm` search field: its strip, the well
 * around the tabs included, is as tall as the field at every width.
 */
export const TABS_TAB_SIZE_CLASS = {
  default: "h-9 px-[calc(--spacing(2.5)-1px)] text-base sm:h-8 sm:text-sm",
  sm: `${STRIP_ITEM_HEIGHT_CLASS} px-[calc(--spacing(2)-1px)] text-sm sm:text-xs`,
} as const satisfies Record<TabsSize, string>;

/** The `default` strip's raised chip under the active tab. */
export const TABS_INDICATOR_DEFAULT_CLASS = `${STRIP_CHIP_CLASS} -z-1`;
