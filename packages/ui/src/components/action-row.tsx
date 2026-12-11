"use client";

import { type ComponentProps, createContext, use } from "react";

import { panic } from "better-result";

import { cn } from "../lib/utils";
import { Button } from "./button";
import { Separator } from "./separator";

/**
 * A row of quiet actions and the metadata beside them (an answer's Copy,
 * Retry and how long it ran; a card's footer). The row owns every metric of
 * what it holds: type size, line height, control height, inline inset, icon
 * size and the gap between items, at every breakpoint alike. Its items take
 * no size or class of their own, so a row cannot mix a label set by one
 * control's metric with text set by another's.
 *
 * `compact` sits under 13px prose (an overlay over a document); `default`
 * under the transcript's body text.
 */
export type ActionRowDensity = "compact" | "default";

const ActionRowContext = createContext<ActionRowDensity | null>(null);

/** The gap between items, in a row and in each group inside it. */
const GAP_CLASS = "gap-1";

/** The row's type, which every item and stray text in it takes. */
const TEXT_CLASS = {
  compact: "text-xs sm:text-xs",
  default: "text-sm sm:text-sm",
} as const satisfies Record<ActionRowDensity, string>;

/**
 * A labelled control in the row: the `xs` button's box at one fixed height
 * and type. Icons are sized here, sized or not, so a glyph a child brings at
 * its own size still matches the row's.
 */
const CONTROL_CLASS = {
  compact:
    "h-6 sm:h-6 gap-1 text-xs sm:text-xs [&_svg]:size-3.5 [&_svg:not([class*='size-'])]:size-3.5 sm:[&_svg:not([class*='size-'])]:size-3.5",
  default:
    "h-7 sm:h-7 gap-1.5 text-sm sm:text-sm [&_svg]:size-4 [&_svg:not([class*='size-'])]:size-4 sm:[&_svg:not([class*='size-'])]:size-4",
} as const satisfies Record<ActionRowDensity, string>;

/** A glyph-only control in the row: a square of the row's control height. */
const ICON_CONTROL_CLASS = {
  compact:
    "size-6 sm:size-6 [&_svg]:size-3.5 not-in-data-[slot=input-group]:[&_svg:not([class*='size-'])]:size-3.5 sm:not-in-data-[slot=input-group]:[&_svg:not([class*='size-'])]:size-3.5",
  default:
    "size-7 sm:size-7 [&_svg]:size-4 not-in-data-[slot=input-group]:[&_svg:not([class*='size-'])]:size-4 sm:not-in-data-[slot=input-group]:[&_svg:not([class*='size-'])]:size-4",
} as const satisfies Record<ActionRowDensity, string>;

/**
 * Text in the row: the controls' height, and their inline inset (the `xs`
 * button's padding plus its 1px border), so every item's words sit one gap
 * from the next item's.
 */
const META_CLASS = {
  compact: "h-6 px-2",
  default: "h-7 px-2",
} as const satisfies Record<ActionRowDensity, string>;

/** A divider spans one line of the row's text, not its controls' boxes. */
const SEPARATOR_CLASS = {
  compact: "h-4",
  default: "h-5",
} as const satisfies Record<ActionRowDensity, string>;

/** Marks each item, so a measurement can find every item of any row. */
const ROW_ITEM_ATTRIBUTE = { "data-ui-row-item": "" } as const;

const useRowDensity = (component: string): ActionRowDensity =>
  use(ActionRowContext) ??
  panic(`${component} renders inside ActionRow, which owns its metrics`);

/** The row's density for a control that also renders outside a row. */
export const useActionRowDensity = (): ActionRowDensity | null =>
  use(ActionRowContext);

/** The classes of a glyph-only control placed in a row of this density. */
export const actionRowIconControlClass = (density: ActionRowDensity): string =>
  cn(ICON_CONTROL_CLASS[density], TEXT_CLASS[density]);

type ActionRowProps = Omit<ComponentProps<"div">, "className"> & {
  density: ActionRowDensity;
};

export const ActionRow = ({ density, ...props }: ActionRowProps) => (
  <ActionRowContext value={density}>
    <div
      {...props}
      className={cn(
        "flex min-w-0 flex-wrap items-center",
        GAP_CLASS,
        TEXT_CLASS[density],
      )}
      data-density={density}
      data-ui-row=""
    />
  </ActionRowContext>
);

/**
 * Items that stay together when the row wraps (actions, a divider and its
 * label), spaced as the row spaces its own.
 */
export const ActionRowGroup = (
  props: Omit<ComponentProps<"div">, "className">,
) => {
  useRowDensity("ActionRowGroup");
  return (
    <div
      {...props}
      className={cn("flex min-w-0 items-center", GAP_CLASS)}
      data-ui-row-group=""
    />
  );
};

type ActionRowButtonProps = Omit<
  ComponentProps<typeof Button>,
  "className" | "layout" | "size" | "variant"
> & {
  /** The row sets its items on one line; a wrapping item breaks its rhythm. */
  layout?: never;
  /** Quiet by default; `outline` for the one action a state asks for. */
  variant?: "muted" | "outline";
};

/** A labelled action in the row, at the row's metrics. */
export const ActionRowButton = ({
  layout: _layout,
  variant = "muted",
  ...props
}: ActionRowButtonProps) => {
  const density = useRowDensity("ActionRowButton");
  return (
    <Button
      {...props}
      {...ROW_ITEM_ATTRIBUTE}
      // Last, so nothing passed in resizes an item; that includes a class a
      // trigger rendering this button would merge in (none in use passes one).
      className={CONTROL_CLASS[density]}
      size="xs"
      variant={variant}
    />
  );
};

/** Status or metadata text in the row (how long it ran, a turn's state). */
export const ActionRowMeta = (
  props: Omit<ComponentProps<"span">, "className">,
) => {
  const density = useRowDensity("ActionRowMeta");
  return (
    <span
      {...props}
      {...ROW_ITEM_ATTRIBUTE}
      className={cn(
        "text-muted-foreground inline-flex shrink-0 items-center",
        META_CLASS[density],
      )}
    />
  );
};

/** A divider between two groups of the row, as tall as a line of its text. */
export const ActionRowSeparator = (
  props: Omit<ComponentProps<typeof Separator>, "className" | "orientation">,
) => {
  const density = useRowDensity("ActionRowSeparator");
  return (
    <Separator
      {...props}
      className={SEPARATOR_CLASS[density]}
      data-ui-row-separator=""
      orientation="vertical"
    />
  );
};
