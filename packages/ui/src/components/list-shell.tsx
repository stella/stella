"use client";

import type * as React from "react";

import { cn } from "../lib/utils";
import { cva } from "../lib/variants";
import type { VariantProps } from "../lib/variants";
import { LIST_GROUP_TITLE_CLASS, LIST_ITEM_BOX_CLASS } from "./list.shared";
import { InlineSkeleton, Skeleton } from "./skeleton";

/*
 * The grouped list's shell (./list.tsx): the group, its header and title, and
 * the surface the rows sit on, with no Base UI and no popup, so a loading
 * view drawn before the app's providers mount renders the list it stands in
 * for. The rows that load replace `ListItemSkeleton`s at their geometry.
 */

const ListGroup = ({
  className,
  ...props
}: React.ComponentProps<"section">) => (
  <section
    className={cn("flex flex-col gap-2.5", className)}
    data-slot="list-group"
    {...props}
  />
);

/**
 * The action sits on the title's line; beside a title with a description it
 * sits at the foot of the two. It wraps under the heading once it no longer
 * fits beside it (a phone), and wraps its own controls within the row's
 * width there.
 */
const ListGroupHeader = ({
  className,
  ...props
}: React.ComponentProps<"header">) => (
  <header
    className={cn(
      "flex flex-wrap items-center gap-x-4 gap-y-2 px-1 has-data-[slot=list-group-description]:items-end",
      className,
    )}
    data-slot="list-group-header"
    {...props}
  />
);

/** Title and description stack; takes the space the header action leaves. */
const ListGroupHeading = ({
  className,
  ...props
}: React.ComponentProps<"div">) => (
  <div
    className={cn("flex min-w-0 flex-1 flex-col gap-0.5", className)}
    data-slot="list-group-heading"
    {...props}
  />
);

/** `destructive` names an irreversible group (a danger zone). */
type ListGroupTitleTone = "default" | "destructive";

const LIST_GROUP_TITLE_TONE_CLASS = {
  default: "text-foreground",
  destructive: "text-destructive-foreground",
} as const satisfies Record<ListGroupTitleTone, string>;

const ListGroupTitle = ({
  className,
  children,
  tone = "default",
  ...props
}: React.ComponentProps<"h2"> & { tone?: ListGroupTitleTone | undefined }) => (
  <h2
    className={cn(
      LIST_GROUP_TITLE_CLASS,
      "text-balance",
      LIST_GROUP_TITLE_TONE_CLASS[tone],
      className,
    )}
    data-slot="list-group-title"
    {...props}
  >
    {children}
  </h2>
);

/** The group's one quiet line under its title. */
const ListGroupDescription = ({
  className,
  ...props
}: React.ComponentProps<"p">) => (
  <p
    className={cn("text-muted-foreground text-xs text-pretty", className)}
    data-slot="list-group-description"
    {...props}
  />
);

/** Quiet trailing affordance on the header row (a link or ghost button). */
const ListGroupAction = ({
  className,
  ...props
}: React.ComponentProps<"div">) => (
  <div
    className={cn(
      "flex max-w-full shrink-0 flex-wrap items-center gap-1",
      className,
    )}
    data-slot="list-group-action"
    {...props}
  />
);

const LIST_SURFACE_CLASS =
  "bg-background ring-border flex flex-col overflow-hidden rounded-xl shadow-xs/5 ring-1";

/**
 * The list's surface for content that is no single `List`: a leading line
 * over its rows, or a table. Hairlines part what stands on it.
 */
const ListSurface = ({ className, ...props }: React.ComponentProps<"div">) => (
  <div
    className={cn(LIST_SURFACE_CLASS, "divide-y", className)}
    data-slot="list-surface"
    {...props}
  />
);

/**
 * The surface. Depth comes from a ring plus a soft shadow, not a frame.
 *
 * Every row but the first draws the hairline above it. A row wrapped in
 * `EntityActions` sits inside its `display: contents` listener, which draws no
 * border, so there the rule reaches the row through it; the menu's anchor, a
 * sibling that is no row, gets none.
 */
const List = ({ className, ...props }: React.ComponentProps<"ul">) => (
  <ul
    className={cn(
      LIST_SURFACE_CLASS,
      "[&>li:not(:first-child)]:border-border [&>li:not(:first-child)]:border-t",
      "[&>.contents[data-slot=entity-actions]:not(:first-child)>*]:border-border [&>.contents[data-slot=entity-actions]:not(:first-child)>*]:border-t",
      className,
    )}
    data-slot="list"
    {...props}
  />
);

const listItemMediaVariants = cva(
  "bg-muted grid size-8 shrink-0 place-items-center overflow-hidden rounded-lg outline-1 -outline-offset-1 outline-black/5 dark:outline-white/10",
  {
    defaultVariants: { variant: "icon" },
    variants: {
      variant: {
        /** A glyph or logo, drawn quietly. */
        icon: "text-muted-foreground [&_svg:not([class*='size-'])]:size-4",
        /** A letter standing in for a name that has no logo. */
        initial: "text-foreground text-xs font-medium",
      },
    },
  },
);

/** Fixed 32px tile for an icon, logo or initial. */
const ListItemMedia = ({
  className,
  variant,
  ...props
}: React.ComponentProps<"div"> &
  VariantProps<typeof listItemMediaVariants>) => (
  <div
    aria-hidden="true"
    className={cn(listItemMediaVariants({ variant }), className)}
    data-slot="list-item-media"
    {...props}
  />
);

/** A row's box: its height floor, inset and the gap between its slots. */
export const LIST_ITEM_ROW_CLASS = `flex w-full text-start ${LIST_ITEM_BOX_CLASS}`;

const LIST_ITEM_TITLE_WIDTHS = ["w-56", "w-44", "w-64", "w-48"] as const;
const LIST_ITEM_DESCRIPTION_WIDTHS = ["w-40", "w-32", "w-36", "w-28"] as const;

type ListItemSkeletonProps = {
  /** Which placeholder row this is: the widths vary row to row. */
  index: number;
  /** A 32px `ListItemMedia` tile before the text. */
  media?: boolean | undefined;
  /** A `ListItemDescription` line under the title. */
  description?: boolean | undefined;
  /** The trailing slot (a date, a status), as wide as its placeholder. */
  trailing?: "text" | undefined;
};

/**
 * A `ListItem` while its data loads: the row's box, and a bar on each line
 * the row will hold (a `text-sm` title, a `text-xs` description, the
 * trailing text), so the row that arrives takes its place without moving
 * anything. Decoration: the loading view announces itself once.
 */
const ListItemSkeleton = ({
  description = true,
  index,
  media = false,
  trailing,
}: ListItemSkeletonProps) => (
  <li aria-hidden="true" className="flex" data-slot="list-item-skeleton">
    <div className={LIST_ITEM_ROW_CLASS}>
      {media && <Skeleton className="size-8 shrink-0 rounded-lg" />}
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex h-5 items-center">
          <InlineSkeleton
            className={cn(
              "h-3.5 max-w-full",
              LIST_ITEM_TITLE_WIDTHS[index % LIST_ITEM_TITLE_WIDTHS.length],
            )}
          />
        </span>
        {description && (
          <span className="flex h-4 items-center">
            <InlineSkeleton
              className={cn(
                "h-3 max-w-full",
                LIST_ITEM_DESCRIPTION_WIDTHS[
                  index % LIST_ITEM_DESCRIPTION_WIDTHS.length
                ],
              )}
            />
          </span>
        )}
      </div>
      {trailing === "text" && (
        <span className="flex h-4 shrink-0 items-center">
          <InlineSkeleton className="h-3 w-12" />
        </span>
      )}
    </div>
  </li>
);

/**
 * The strip that names the day over that day's rows, in a list that runs by
 * day. It draws the rule under itself; the one above comes from the list that
 * parts the days, so the first day needs no exception.
 */
const ListDayHeading = ({
  children,
  className,
  ...props
}: React.ComponentProps<"h2">) => (
  <h2
    className={cn(
      "bg-muted-subtle text-muted-foreground border-b px-4 py-2 text-xs font-normal tabular-nums",
      className,
    )}
    data-slot="list-day-heading"
    {...props}
  >
    {children}
  </h2>
);

/** A group title whose text waits on data: a bar on the title's line. */
const ListGroupTitlePending = () => (
  <span
    aria-hidden="true"
    className="flex h-5 items-center"
    data-slot="list-group-title-skeleton"
  >
    <InlineSkeleton className="h-3.5 w-24" />
  </span>
);

export {
  List,
  ListDayHeading,
  ListGroup,
  ListGroupAction,
  ListGroupDescription,
  ListGroupHeader,
  ListGroupHeading,
  ListGroupTitle,
  ListGroupTitlePending,
  ListItemMedia,
  ListItemSkeleton,
  ListSurface,
};
export type { ListGroupTitleTone };
