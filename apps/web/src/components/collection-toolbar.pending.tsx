import type { ReactNode, Ref } from "react";

import {
  ArrowDownIcon,
  ArrowUpIcon,
  ChevronDownIcon,
  PlusIcon,
  SlidersHorizontalIcon,
} from "@stll/ui/icons";
import { TOOLBAR_ROW_HEIGHT } from "@stll/ui/layout-tokens";
import { cn } from "@stll/ui/utils";

/*
 * The toolbar row a collection page (Matters, the Intelligence library) opens
 * with, under the shell's top bar that carries the page's title. Both phases
 * of every such page draw this one row: the loaded toolbar fills it with live
 * controls, the loading view with their faces, so the pages cannot drift
 * apart from each other or from their own loading views. Its order is fixed:
 * the view switch, the search, a rule, the sort and other view controls, and
 * the create action at the end; every control is one height (`xs` buttons,
 * `sm` tabs and search field).
 */

/** The row's end slot (the create action), whose automatic start margin is
 *  the row's free space: a measure of the row leaves that margin out. */
export const COLLECTION_TOOLBAR_END_SELECTOR = "[data-collection-toolbar-end]";

/** The search field's share of the toolbar row. */
export const COLLECTION_SEARCH_FIELD_CLASS =
  "min-w-0 flex-1 sm:w-64 sm:max-w-[40%] sm:flex-none";

type CollectionToolbarShellProps = {
  /** Names the row for the page (`data-slot`). */
  slot: string;
  /**
   * Which part of the collection is open: tabs with counts for a few peer
   * types people switch between often, a menu with a chevron for a default
   * and a rarely visited alternative. Tabs give way to the menu wherever the
   * row has no room for all of them; the row is a size container
   * (`collection-toolbar`) for that.
   */
  viewSwitch: ReactNode;
  search: ReactNode;
  /** How the collection is shown (sort, layout), after a rule. */
  view: ReactNode;
  /** The create action, at the row's end, or nothing. */
  create: ReactNode;
  /** The row, for a switch that measures the room it has. */
  ref?: Ref<HTMLDivElement> | undefined;
};

/**
 * The row's one layout: the view switch, the search field, a rule, the view
 * controls, and the create action at the end.
 */
export const CollectionToolbarShell = ({
  create,
  ref,
  search,
  slot,
  view,
  viewSwitch,
}: CollectionToolbarShellProps) => (
  <div
    className={cn("flex items-center gap-1 border-b px-2", TOOLBAR_ROW_HEIGHT)}
    data-slot={slot}
    ref={ref}
  >
    {viewSwitch}
    {search}
    <span aria-hidden="true" className="bg-border mx-1 h-4 w-px shrink-0" />
    {view}
    <div
      className="ms-auto flex items-center gap-1"
      data-collection-toolbar-end=""
    >
      {create}
    </div>
  </div>
);

/**
 * The sort chip's content: the glyph, the sort's name (from `sm`) and its
 * direction. `label` and `direction` are a bar until the sort is read.
 */
export const CollectionSortChipContent = ({
  direction,
  label,
}: {
  label: ReactNode;
  direction: ReactNode;
}) => (
  <>
    <SlidersHorizontalIcon />
    <span className="text-muted-foreground hidden text-xs sm:inline">
      {label}
    </span>
    {direction}
  </>
);

/** The arrow for the sort's direction. */
export const CollectionSortDirectionIcon = ({ desc }: { desc: boolean }) =>
  desc ? (
    <ArrowDownIcon className="size-3" />
  ) : (
    <ArrowUpIcon className="size-3" />
  );

/**
 * A view menu's trigger content: the current choice and the chevron that
 * marks it as a menu (Matters' status, the library's type on phones).
 */
export const CollectionMenuTriggerContent = ({
  label,
}: {
  label: ReactNode;
}) => (
  <>
    {label}
    <ChevronDownIcon />
  </>
);

/** The create button's content: the glyph, and its name from `sm`. */
export const CollectionCreateContent = ({ label }: { label: ReactNode }) => (
  <>
    <PlusIcon />
    <span className="hidden sm:inline">{label}</span>
  </>
);
