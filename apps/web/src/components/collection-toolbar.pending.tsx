import { useState } from "react";
import type { ReactNode, Ref } from "react";

import { SearchFieldFace } from "@stll/ui/control-face";
import { useObservedValue } from "@stll/ui/effects-dom";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  ChevronDownIcon,
  PlusIcon,
  SlidersHorizontalIcon,
} from "@stll/ui/icons";
import { TOOLBAR_ROW_HEIGHT } from "@stll/ui/layout-tokens";
import { cn } from "@stll/ui/utils";

import { cssPixels as px } from "@/components/collection-toolbar.logic";

/*
 * The toolbar row a collection page (Matters, the Intelligence library, a
 * matter's billing pages) opens with, under the shell's top bar that carries the page's title. Both phases
 * of every such page draw this one row: the loaded toolbar fills it with live
 * controls, the loading view with their faces, so the pages cannot drift
 * apart from each other or from their own loading views. Its order is fixed:
 * the view switch where the collection has more than one view, the search, a
 * rule, the sort and other view controls, then at the end the quiet actions and
 * the create action; every control is one height.
 */

/** The row's end slot (the create action), whose automatic start margin is
 *  the row's free space: a measure of the row leaves that margin out. */
const END_SELECTOR = "[data-collection-toolbar-end]";

/** The search field's share of the toolbar row: a fixed width where the row
 *  has room for everything, otherwise what the other controls leave. It
 *  gives way at every width, so the create action is never cut off. */
export const COLLECTION_SEARCH_FIELD_CLASS =
  "w-32 min-w-0 flex-auto @2xl/collection-toolbar:w-64 @2xl/collection-toolbar:flex-initial";

/** The search field of a loading row; `children` is its placeholder. */
export const CollectionSearchFieldFace = ({
  children,
}: {
  children: ReactNode;
}) => (
  <SearchFieldFace className={COLLECTION_SEARCH_FIELD_CLASS} size="sm">
    {children}
  </SearchFieldFace>
);

type CollectionToolbarShellProps = {
  /** Names the row for the page (`data-slot`). */
  slot: string;
  /** What parts the row from the page: a line, or the page's own space where
   *  it opens with a headline. */
  edge?: "rule" | "space";
  /**
   * Which part of the collection is open: tabs with counts for a few peer
   * types people switch between often, a menu with a chevron for a default
   * and a rarely visited alternative. Tabs give way to the menu wherever the
   * row has no room for all of them; the row is a size container
   * (`collection-toolbar`) for that. Left out by a collection with one view.
   */
  viewSwitch?: ReactNode;
  /** Left out by a page whose list has no search. */
  search?: ReactNode;
  /** How the collection is shown (sort, layout), after a rule. Left out by a
   *  list with one order and one layout, and the rule with it. */
  view?: ReactNode;
  /** What else the page can do, quieter than and before the create action. */
  actions?: ReactNode;
  /** The create action, at the row's end, or nothing. */
  create: ReactNode;
  ref?: Ref<HTMLDivElement> | undefined;
};

/**
 * The row's one layout: the view switch, the search field, a rule, the view
 * controls, and the quiet and create actions at the end.
 */
export const CollectionToolbarShell = ({
  actions,
  create,
  edge = "rule",
  ref,
  search,
  slot,
  view,
  viewSwitch,
}: CollectionToolbarShellProps) => (
  <div
    className={cn(
      "@container/collection-toolbar flex items-center gap-1 px-2",
      TOOLBAR_ROW_HEIGHT,
      edge === "rule" && "border-b",
    )}
    data-slot={slot}
    ref={ref}
  >
    {viewSwitch}
    {search}
    {view !== undefined && (
      <>
        <span aria-hidden="true" className="bg-border mx-1 h-4 w-px shrink-0" />
        {view}
      </>
    )}
    <div
      className="ms-auto flex shrink-0 items-center gap-1"
      data-collection-toolbar-end=""
    >
      {actions}
      {create}
    </div>
  </div>
);

/**
 * The sort chip's content: the glyph, the sort's name (in a wide row) and its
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
    <span className="text-muted-foreground hidden text-xs @xl/collection-toolbar:inline">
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

/** The create button's content: the glyph, and its name where the row has room. */
export const CollectionCreateContent = ({ label }: { label: ReactNode }) => (
  <>
    <PlusIcon />
    <span className="hidden @md/collection-toolbar:inline">{label}</span>
  </>
);

/** Which form the view switch takes: the tabs, where the row has room for
 *  every one of them, or the menu. */
type ViewSwitchForm = "tabs" | "menu";

const SWITCH_SELECTOR = "[data-view-switch]";
const TABS_SLOT_SELECTOR = '[data-view-switch="tabs"]';
const MEASURE_SELECTOR = "[data-view-switch-measure]";

/**
 * Whether the row has room for every tab: its content box, less every other
 * control and the gaps between them, against the tabs' natural width (read
 * off their inert copy). The answer never depends on the form that shows: the
 * other controls keep their widths, and the search is narrower than its own
 * only in a full row, where tabs are squeezed below their natural width too.
 */
const measureViewSwitch = (row: HTMLElement): ViewSwitchForm => {
  const copy = row.querySelector(MEASURE_SELECTOR);
  if (copy === null) {
    return "menu";
  }
  const rowStyle = getComputedStyle(row);
  // The switch is one slot whichever form shows, with the tabs' margins.
  const tabsSlot = row.querySelector(TABS_SLOT_SELECTOR);
  const tabsStyle = tabsSlot === null ? null : getComputedStyle(tabsSlot);
  let used =
    tabsStyle === null
      ? 0
      : px(tabsStyle.marginInlineStart) + px(tabsStyle.marginInlineEnd);
  let slots = 1;
  for (const child of row.children) {
    const style = getComputedStyle(child);
    if (
      child.matches(SWITCH_SELECTOR) ||
      style.display === "none" ||
      style.position === "absolute"
    ) {
      continue;
    }
    // A search that fills the row leaves no room for the tabs.
    if (style.flexGrow !== "0") {
      return "menu";
    }
    slots += 1;
    used += child.getBoundingClientRect().width;
    // The end slot's automatic margin is the free space, not a width.
    if (!child.matches(END_SELECTOR)) {
      used += px(style.marginInlineStart) + px(style.marginInlineEnd);
    }
  }
  // Fractional widths (`clientWidth` rounds), so the loading row and the
  // loaded one agree to the fraction of a pixel.
  const room =
    row.getBoundingClientRect().width -
    px(rowStyle.borderInlineStartWidth) -
    px(rowStyle.borderInlineEndWidth) -
    px(rowStyle.paddingInlineStart) -
    px(rowStyle.paddingInlineEnd) -
    used -
    px(rowStyle.columnGap) * Math.max(0, slots - 1);
  return copy.getBoundingClientRect().width <= room ? "tabs" : "menu";
};

/** The form the row has room for, measured again whenever the row or any
 *  control in it (the tabs' copy included) changes size; `null` until the
 *  row is laid out. */
const useViewSwitchForm = (row: HTMLDivElement | null) =>
  useObservedValue<HTMLDivElement, ViewSwitchForm | null>(
    row,
    (observed, emit) => {
      const measure = () => emit(measureViewSwitch(observed));
      measure();
      if (typeof ResizeObserver === "undefined") {
        return () => undefined;
      }
      const observer = new ResizeObserver(measure);
      observer.observe(observed);
      for (const child of observed.children) {
        observer.observe(child);
      }
      const copy = observed.querySelector(MEASURE_SELECTOR);
      if (copy !== null) {
        observer.observe(copy);
      }
      return () => observer.disconnect();
    },
    [],
    null,
  );

/**
 * The row with a view switch that is tabs where they fit and a menu where
 * they do not. Both phases of a page measure the same way, each on its own
 * copy of its tabs, so the loading row and the loaded one pick the same
 * form; until the row has measured (a render before layout) it shows the
 * menu, which fits any width.
 */
export const CollectionToolbarRow = ({
  menu,
  tabs,
  tabsMeasure,
  ...row
}: Omit<CollectionToolbarShellProps, "ref" | "viewSwitch"> & {
  /** A tab per view, where the row has room. */
  tabs: ReactNode;
  /** The same tabs as an inert face, labels and counts as drawn, for the
   *  measure; never the interactive tabs a second time. */
  tabsMeasure: ReactNode;
  /** The same switch where the tabs would not fit: a menu naming the open
   *  view. */
  menu: ReactNode;
}) => {
  const [element, setElement] = useState<HTMLDivElement | null>(null);
  const tabsShown = useViewSwitchForm(element) === "tabs";
  return (
    <CollectionToolbarShell
      {...row}
      ref={setElement}
      viewSwitch={
        <>
          <div
            className={cn("me-1 min-w-0 shrink", tabsShown ? "flex" : "hidden")}
            data-view-switch="tabs"
          >
            {tabs}
          </div>
          <div
            className={cn("shrink-0", tabsShown ? "hidden" : "flex")}
            data-view-switch="menu"
          >
            {menu}
          </div>
          {/* The tabs again at their natural width, for the measure: out of
              the row's flow and clipped to nothing, so the copy never
              widens the row or the page. */}
          <div
            aria-hidden="true"
            className="pointer-events-none invisible absolute size-0 overflow-hidden"
            inert
          >
            <div className="w-max" data-view-switch-measure="">
              {tabsMeasure}
            </div>
          </div>
        </>
      }
    />
  );
};
