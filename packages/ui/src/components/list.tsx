"use client";

import type * as React from "react";

import { mergeProps } from "@base-ui/react/merge-props";
import { useRender } from "@base-ui/react/use-render";

import { cn } from "../lib/utils";
import { cva } from "../lib/variants";
import type { VariantProps } from "../lib/variants";
import { AnimatedCount } from "./animated-count";
import {
  List,
  LIST_ITEM_ROW_CLASS,
  ListGroup,
  ListGroupAction,
  ListGroupDescription,
  ListGroupHeader,
  ListGroupHeading,
  ListGroupTitle,
  ListItemMedia,
} from "./list-shell";
import { TruncatedText } from "./truncated-text";
import type { TruncatedTextLines } from "./truncated-text";

/*
 * Grouped list: a titled section holding one surface of hairline-divided
 * rows. Use it for settings and inventories of named things (connections,
 * sessions, members, keys) where each row is icon + name + one quiet line +
 * trailing status or action. Rows never scroll sideways: the content column
 * truncates and the trailing column keeps its width, so actions stay on
 * screen at any viewport. The group, its header, title and description and
 * the surface live in ./list-shell.tsx, beside the rows' loading placeholder.
 */

/**
 * Quiet item count after the title; shows matches while a search filters,
 * and a changed digit fades in rather than snapping. `count` arrives
 * formatted in the caller's locale.
 */
const ListGroupCount = ({
  className,
  count,
  ...props
}: Omit<React.ComponentProps<"span">, "children"> & { count: string }) => (
  <span
    className={cn("text-muted-foreground ms-1.5 font-normal", className)}
    data-slot="list-group-count"
    {...props}
  >
    <AnimatedCount value={count} />
  </span>
);

/**
 * How a row lays its content and actions out.
 * - `inline` (default): the text and the actions share one line; the actions
 *   keep their width and the text truncates.
 * - `wrap`: for a row with several actions (setup steps, downloads). When the
 *   text and the actions do not fit side by side, the actions move under the
 *   text and wrap among themselves, so none is cut off on a phone.
 */
type ListItemLayout = "inline" | "wrap";

const LIST_ITEM_LAYOUT_CLASS = {
  inline: "",
  wrap: cn(
    "flex-wrap",
    "[&>[data-slot=list-item-content]]:min-w-48 [&>[data-slot=list-item-content]]:basis-48",
    "[&>[data-slot=list-item-actions]]:ms-auto [&>[data-slot=list-item-actions]]:max-w-full [&>[data-slot=list-item-actions]]:flex-wrap [&>[data-slot=list-item-actions]]:justify-end",
  ),
} as const satisfies Record<ListItemLayout, string>;

/**
 * What a row's own fill says.
 * - `plain` (default): nothing.
 * - `pressable`: a row whose title is a button stretched over it, so the
 *   whole row answers the pointer as a `render`ed row does.
 * - `current`: the row whose details are open.
 * - `chosen`: a row picked for later, not the current one.
 */
type ListItemSurface = "plain" | "pressable" | "current" | "chosen";

const LIST_ITEM_SURFACE_CLASS = {
  plain: "",
  pressable: "hover:bg-muted/50",
  current: "bg-accent",
  chosen: "bg-accent/20",
} as const satisfies Record<ListItemSurface, string>;

/**
 * One row. Pass `render` (a link or button element) to make the whole row the
 * target; then keep other interactive elements out of it. Rows with their own
 * trailing buttons stay a plain `li` and put the actions in `ListItemActions`.
 */
const ListItem = ({
  className,
  layout = "inline",
  render,
  surface = "plain",
  children,
  ...props
}: useRender.ComponentProps<"div"> & {
  layout?: ListItemLayout | undefined;
  surface?: ListItemSurface | undefined;
}) => {
  const defaultProps = {
    className: cn(
      LIST_ITEM_ROW_CLASS,
      LIST_ITEM_LAYOUT_CLASS[layout],
      LIST_ITEM_SURFACE_CLASS[surface],
      render !== undefined &&
        "hover:bg-muted/50 focus-visible:bg-muted/50 focus-visible:ring-ring cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-inset",
      className,
    ),
    "data-slot": "list-item",
    children,
  };
  const row = useRender({
    defaultTagName: "div",
    props: mergeProps<"div">(defaultProps, props),
    render,
  });
  // The `li` carries the divider; the row inside it carries layout and focus.
  return <li className="flex">{row}</li>;
};

const ListItemContent = ({
  className,
  ...props
}: React.ComponentProps<"div">) => (
  <div
    className={cn("flex min-w-0 flex-1 flex-col gap-0.5", className)}
    data-slot="list-item-content"
    {...props}
  />
);

/**
 * A row's lines take their direction from their own text (`dir="auto"`), so
 * a left-to-right line (an English name, an address) in a right-to-left
 * interface reads in its own order; it still aligns to its end there, which
 * is the row's start, so every line starts at the row's leading edge.
 */
const LIST_ITEM_LINE_CLASS = "rtl:[&:dir(ltr)]:text-end";

const listItemTitleVariants = cva("text-foreground text-sm font-medium", {
  defaultVariants: { variant: "name" },
  variants: {
    variant: {
      /** A name: one line, cut at the end. */
      name: "",
      /** A statement a reader must see whole to judge (a proposed fact): up
       *  to two lines, then cut. */
      statement: "text-pretty wrap-break-word",
    },
  },
});

type ListItemTitleVariant = NonNullable<
  VariantProps<typeof listItemTitleVariants>["variant"]
>;

const LIST_ITEM_TITLE_LINES = {
  name: 1,
  statement: 2,
} as const satisfies Record<ListItemTitleVariant, TruncatedTextLines>;

const ListItemTitle = ({
  className,
  variant,
  ...props
}: React.ComponentProps<"span"> &
  VariantProps<typeof listItemTitleVariants>) => (
  <TruncatedText
    className={cn(
      listItemTitleVariants({ variant }),
      LIST_ITEM_LINE_CLASS,
      className,
    )}
    data-slot="list-item-title"
    dir="auto"
    lines={LIST_ITEM_TITLE_LINES[variant ?? "name"]}
    {...props}
  />
);

const listItemDescriptionVariants = cva("text-muted-foreground text-xs", {
  defaultVariants: { variant: "text" },
  variants: {
    variant: {
      /** Prose, cut to one line so long provider copy cannot widen the row. */
      text: "wrap-break-word",
      /** Prose that genuinely needs a second line (a reason, an error). */
      paragraph: "wrap-break-word",
      /** A URL or command: monospace, left-to-right, cut at the end. */
      code: "font-mono",
    },
  },
});

/**
 * Secondary line, one line by default. Use the `paragraph` variant (two
 * lines) or `lines` when more is genuinely needed; never `whitespace-nowrap`.
 */
const ListItemDescription = ({
  className,
  variant,
  lines,
  ...props
}: React.ComponentProps<"span"> &
  VariantProps<typeof listItemDescriptionVariants> & {
    lines?: TruncatedTextLines;
  }) => (
  <TruncatedText
    className={cn(
      listItemDescriptionVariants({ variant }),
      LIST_ITEM_LINE_CLASS,
      className,
    )}
    data-slot="list-item-description"
    dir={variant === "code" ? "ltr" : "auto"}
    lines={lines ?? (variant === "paragraph" ? 2 : 1)}
    {...props}
  />
);

const ListItemActions = ({
  className,
  ...props
}: React.ComponentProps<"div">) => (
  <div
    className={cn("flex shrink-0 items-center gap-2", className)}
    data-slot="list-item-actions"
    {...props}
  />
);

/** Single-line empty row inside a `List`. Phrase it as the next action. */
const ListEmpty = ({ className, ...props }: React.ComponentProps<"li">) => (
  <li
    className={cn(
      "text-muted-foreground flex min-h-14 items-center gap-2 px-4 py-2.5 text-sm",
      className,
    )}
    data-slot="list-empty"
    {...props}
  />
);

type StatusTone = "neutral" | "success" | "warning" | "destructive";

const STATUS_DOT_CLASS = {
  neutral: "bg-foreground-disabled",
  success: "bg-success",
  warning: "bg-warning",
  destructive: "bg-destructive",
} as const satisfies Record<StatusTone, string>;

/**
 * Dot + label status. The label always carries the meaning; the dot only
 * reinforces it, so colour is never the sole signal.
 */
const ListItemStatus = ({
  tone = "neutral",
  className,
  children,
  ...props
}: React.ComponentProps<"span"> & { tone?: StatusTone }) => (
  <span
    className={cn(
      "text-muted-foreground inline-flex items-center gap-1.5 text-xs whitespace-nowrap",
      className,
    )}
    data-slot="list-item-status"
    data-tone={tone}
    {...props}
  >
    <span
      aria-hidden="true"
      className={cn("size-1.5 shrink-0 rounded-full", STATUS_DOT_CLASS[tone])}
    />
    {children}
  </span>
);

export {
  List,
  ListEmpty,
  ListGroup,
  ListGroupAction,
  ListGroupCount,
  ListGroupDescription,
  ListGroupHeader,
  ListGroupHeading,
  ListGroupTitle,
  ListItem,
  ListItemActions,
  ListItemContent,
  ListItemDescription,
  ListItemMedia,
  ListItemStatus,
  ListItemTitle,
};
export type { ListItemLayout, ListItemSurface, StatusTone };
