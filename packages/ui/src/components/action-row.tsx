"use client";

import {
  type ComponentProps,
  createContext,
  use,
  useId,
  useState,
} from "react";

import { panic } from "better-result";

import { useObservedValue } from "../effects/dom";
import { cn } from "../lib/utils";
import { Button } from "./button";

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

/**
 * The ids of the divided groups that start a line of the row, spaced; `null`
 * until the row is measured, when a divider could still lead a line.
 */
const LineStartContext = createContext<string | null>(null);

/**
 * The gap between items, in a row and in each group inside it, kept in a
 * custom property so a group's divider can centre itself in it.
 */
const GAP_CLASS = "[--action-row-gap:--spacing(1)] gap-(--action-row-gap)";

/** The row's type, which every item and stray text in it takes. */
const TEXT_CLASS = {
  compact: "text-xs sm:text-xs",
  default: "text-sm sm:text-sm",
} as const satisfies Record<ActionRowDensity, string>;

/**
 * A labelled control in the row: the `xs` button's box at one fixed height
 * and type. Icons are sized here, sized or not, so a glyph a child brings at
 * its own size still matches the row's, and sit flush with the inset (no
 * optical pull-in), so a glyph is as far from a neighbour as a word.
 */
const CONTROL_CLASS = {
  compact:
    "h-6 sm:h-6 gap-1 [&_svg]:mx-0 text-xs sm:text-xs [&_svg]:size-3.5 [&_svg:not([class*='size-'])]:size-3.5 sm:[&_svg:not([class*='size-'])]:size-3.5",
  default:
    "h-7 sm:h-7 gap-1.5 [&_svg]:mx-0 text-sm sm:text-sm [&_svg]:size-4 [&_svg:not([class*='size-'])]:size-4 sm:[&_svg:not([class*='size-'])]:size-4",
} as const satisfies Record<ActionRowDensity, string>;

/**
 * Text in the row: the controls' height, and their inline inset (the `xs`
 * button's padding plus its 1px border), so every item's words sit one gap
 * from the next item's.
 */
const META_CLASS = {
  compact: "min-h-6 px-2",
  default: "min-h-7 px-2",
} as const satisfies Record<ActionRowDensity, string>;

/**
 * A group's divider: a rule as tall as a line of the row's text, centred in
 * the gap before the group. It takes no room, so showing or dropping it never
 * moves an item.
 */
const DIVIDER_CLASS = {
  compact:
    "bg-border pointer-events-none absolute top-1/2 h-4 w-px -translate-y-1/2 start-[calc(var(--action-row-gap)*-0.5_-_0.5px)]",
  default:
    "bg-border pointer-events-none absolute top-1/2 h-5 w-px -translate-y-1/2 start-[calc(var(--action-row-gap)*-0.5_-_0.5px)]",
} as const satisfies Record<ActionRowDensity, string>;

/** The row's own divided groups, not those of a row nested in it. */
const dividedGroups = (row: HTMLDivElement) =>
  [...row.querySelectorAll("[data-ui-row-divided]")].flatMap((group) =>
    group instanceof HTMLElement && group.closest("[data-ui-row]") === row
      ? [group]
      : [],
  );

/** Whether a mutation only drew or dropped dividers, which move nothing. */
const onlyDividers = (record: MutationRecord): boolean =>
  [...record.addedNodes, ...record.removedNodes].every(
    (node) => node instanceof Element && node.matches("[data-ui-row-divider]"),
  );

/**
 * The divided groups of `row` whose inline start is the row's: the first on
 * their line, where a divider would lead the line instead of parting two
 * items. Re-read whenever the row or anything in it resizes or changes,
 * which is whenever its lines can break differently.
 */
const observeLineStarts = (
  row: HTMLDivElement,
  emit: (ids: string | null) => void,
): (() => void) => {
  const measure = () => {
    const groups = dividedGroups(row);
    if (groups.length === 0) {
      emit("");
      return;
    }
    const rtl = getComputedStyle(row).direction === "rtl";
    const edge = (element: Element) => {
      const box = element.getBoundingClientRect();
      return rtl ? box.right : box.left;
    };
    const rowEdge = edge(row);
    emit(
      groups
        .filter((group) => Math.abs(edge(group) - rowEdge) < 1)
        .map((group) => group.dataset["uiRowDivided"] ?? "")
        .join(" "),
    );
  };
  measure();
  if (typeof ResizeObserver === "undefined") {
    return () => undefined;
  }
  const resized = new ResizeObserver(measure);
  // Items resize without resizing the row (a label that changes), and that
  // can move where its lines break; a row with no divider has none to place.
  const observeAll = () => {
    resized.disconnect();
    resized.observe(row);
    if (dividedGroups(row).length === 0) {
      return;
    }
    for (const child of row.querySelectorAll(
      "[data-ui-row-item], [data-ui-row-group]",
    )) {
      if (child.closest("[data-ui-row]") === row) {
        resized.observe(child);
      }
    }
  };
  observeAll();
  const changed = new MutationObserver((records) => {
    if (records.every(onlyDividers)) {
      return;
    }
    observeAll();
    measure();
  });
  changed.observe(row, { childList: true, subtree: true });
  return () => {
    changed.disconnect();
    resized.disconnect();
  };
};

/** Marks each item, so a measurement can find every item of any row. */
const ROW_ITEM_ATTRIBUTE = { "data-ui-row-item": "" } as const;

const useRowDensity = (component: string): ActionRowDensity =>
  use(ActionRowContext) ??
  panic(`${component} renders inside ActionRow, which owns its metrics`);

/** The row's density for a control that also renders outside a row. */
export const useActionRowDensity = (): ActionRowDensity | null =>
  use(ActionRowContext);

/**
 * The classes of a control a row adopts (an `xs` button it does not render
 * itself), glyph-only ones included: they keep the `xs` inset rather than a
 * square, so their glyph sits as far from a neighbour as a label does.
 */
export const actionRowControlClass = (density: ActionRowDensity): string =>
  CONTROL_CLASS[density];

type ActionRowProps = Omit<ComponentProps<"div">, "className" | "ref"> & {
  density: ActionRowDensity;
};

export const ActionRow = ({ density, ...props }: ActionRowProps) => {
  const [row, setRow] = useState<HTMLDivElement | null>(null);
  const lineStarts = useObservedValue(row, observeLineStarts, [], null);
  return (
    <ActionRowContext value={density}>
      <LineStartContext value={lineStarts}>
        <div
          {...props}
          ref={setRow}
          className={cn(
            "flex min-w-0 flex-wrap items-center",
            GAP_CLASS,
            TEXT_CLASS[density],
          )}
          data-density={density}
          data-ui-row=""
        />
      </LineStartContext>
    </ActionRowContext>
  );
};

type ActionRowGroupProps = Omit<ComponentProps<"div">, "className"> & {
  /** `divider`: a rule parts this group from the items before it, dropped
   *  when the group starts a line. */
  lead?: "divider" | "none";
};

/**
 * Items that stay together when the row wraps (actions, a label and what it
 * names), spaced as the row spaces its own.
 */
export const ActionRowGroup = ({
  children,
  lead = "none",
  ...props
}: ActionRowGroupProps) => {
  const density = useRowDensity("ActionRowGroup");
  const id = useId();
  const lineStarts = use(LineStartContext);
  const divided =
    lead === "divider" &&
    lineStarts !== null &&
    !lineStarts.split(" ").includes(id);
  return (
    <div
      {...props}
      className={cn(
        "flex min-w-0 items-center",
        GAP_CLASS,
        lead === "divider" && "relative",
      )}
      data-ui-row-divided={lead === "divider" ? id : undefined}
      data-ui-row-group=""
    >
      {divided && (
        <span
          aria-hidden="true"
          className={DIVIDER_CLASS[density]}
          data-ui-row-divider=""
        />
      )}
      {children}
    </div>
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
        "text-muted-foreground inline-flex max-w-full min-w-0 flex-wrap items-center",
        META_CLASS[density],
      )}
    />
  );
};
