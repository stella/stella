"use client";

import { useState } from "react";
import type * as React from "react";
import { flushSync } from "react-dom";

import { cn } from "../lib/utils";
import { Button } from "./button";
import { ListItem } from "./list";

/*
 * A list beside or above other content: its first few rows, then one quiet
 * row that shows the rest. It draws rows only, so it goes inside the list the
 * caller already has (`List`, a `<ul>`), and the opened list grows with the
 * page: never put it in a scroll box of its own. A collection that loads in
 * pages, and a table, keep their own paging.
 */

/** Rows to show of `total` when `limit` is the cap: a cap that would hide a
 *  single row spends that row's place on saying so, so it shows the row. */
const cappedCount = (total: number, limit: number): number =>
  total <= limit + 1 ? total : limit;

type CappedItemsExpansion = {
  expanded: boolean;
  onExpandedChange: (expanded: boolean) => void;
};

/** The items `CappedItems` draws, for a caller that says something about the
 *  visible ones and so holds `expansion` itself. */
export const shownCappedItems = <Item,>({
  expanded,
  items,
  limit,
}: {
  expanded: boolean;
  items: readonly Item[];
  limit: number;
}): readonly Item[] =>
  expanded ? items : items.slice(0, cappedCount(items.length, limit));

/**
 * Where the row that shows the rest stands.
 * - `list`: a row of a grouped `List`.
 * - `compact`: a small button under tight rows in a plain `<ul>`.
 * - `inline`: the last item of a line that wraps (a row of chips).
 * - `text`: a line of running text, inside a paragraph (a toast).
 */
export type CappedItemsPlacement = "list" | "compact" | "inline" | "text";

type CappedItemsLabels = {
  /** Names how many rows are hidden: "Show 7 more". */
  showMore: (hidden: number) => string;
  /** Without it, an opened list stays open. */
  showLess?: string | undefined;
};

type CappedItemsProps<Item> = {
  items: readonly Item[];
  limit: number;
  labels: CappedItemsLabels;
  placement: CappedItemsPlacement;
  /** Whether all rows are open, held by the caller; else held here. */
  expansion?: CappedItemsExpansion | undefined;
  /** Places the row that shows the rest: its margin. */
  className?: string | undefined;
  /** Draws one row as exactly one keyed element. */
  children: (item: Item) => React.ReactNode;
};

/**
 * Hands focus to the row, not to the control in it: a link may open its
 * preview on focus, over the rows just asked for. Tab goes on to the control.
 */
const focusRow = (row: HTMLElement) => {
  if (row.tabIndex < 0) {
    // Reachable from here only: the row stays out of the tab order.
    row.tabIndex = -1;
  }
  row.focus();
};

export const CappedItems = <Item,>({
  children,
  className,
  expansion,
  items,
  labels,
  limit,
  placement,
}: CappedItemsProps<Item>) => {
  const [ownExpanded, setOwnExpanded] = useState(false);
  const expanded = expansion?.expanded ?? ownExpanded;
  const setExpanded = expansion?.onExpandedChange ?? setOwnExpanded;
  const hidden = items.length - cappedCount(items.length, limit);
  const label = expanded ? labels.showLess : labels.showMore(hidden);
  const toggle = ({ currentTarget }: React.MouseEvent<HTMLElement>) => {
    if (expanded) {
      flushSync(() => setExpanded(false));
      currentTarget.scrollIntoView({ block: "nearest" });
      return;
    }
    const toggleRow =
      placement === "text"
        ? currentTarget.parentElement
        : currentTarget.closest("li");
    const lastShown = toggleRow?.previousElementSibling;
    flushSync(() => setExpanded(true));
    // The first new row stands where the button stood, so reading goes on
    // from there instead of from the end of the list or the top of the page.
    const revealed = lastShown?.nextElementSibling;
    if (revealed instanceof HTMLElement) {
      focusRow(revealed);
    }
  };
  return (
    <>
      {shownCappedItems({ expanded, items, limit }).map(children)}
      {hidden > 0 && label !== undefined && (
        <CappedItemsToggle
          className={className}
          expanded={expanded}
          label={label}
          onClick={toggle}
          placement={placement}
        />
      )}
    </>
  );
};

const TOGGLE_FACE = {
  compact: { size: "xs", variant: "muted" },
  inline: { size: "inline", variant: "muted" },
  // Underlined: in running text nothing else says the words act.
  text: { size: "inline", variant: "link" },
} as const satisfies Record<
  Exclude<CappedItemsPlacement, "list">,
  Pick<React.ComponentProps<typeof Button>, "size" | "variant">
>;

type CappedItemsToggleProps = {
  className: string | undefined;
  expanded: boolean;
  label: string;
  onClick: (event: React.MouseEvent<HTMLElement>) => void;
  placement: CappedItemsPlacement;
};

const CappedItemsToggle = ({
  className,
  expanded,
  label,
  onClick,
  placement,
}: CappedItemsToggleProps) => {
  if (placement === "list") {
    return (
      <ListItem
        aria-expanded={expanded}
        className={className}
        onClick={onClick}
        render={<Button variant="plain" />}
      >
        <span className="text-muted-foreground text-sm">{label}</span>
      </ListItem>
    );
  }
  const button = (
    <Button
      aria-expanded={expanded}
      onClick={onClick}
      {...TOGGLE_FACE[placement]}
    >
      {label}
    </Button>
  );
  return placement === "text" ? (
    <span className={cn("block", className)}>{button}</span>
  ) : (
    <li className={className}>{button}</li>
  );
};
