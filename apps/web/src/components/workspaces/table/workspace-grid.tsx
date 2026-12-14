import { createContext, useContext } from "react";

import { containedEventHandler } from "@stll/ui/use-contained-handler";
import { cn } from "@stll/ui/utils";

import { TOOLBAR_ROW_HEIGHT, TOOLBAR_ROW_MIN_HEIGHT } from "@/lib/consts";

export const SELECT_COLUMN_SIZE = 48;

const WORKSPACE_TABLE_COLUMNS_VAR = "var(--workspace-table-columns)";

/**
 * The element a workspace table scrolls its rows in. Named so a screen that
 * moves the reader to the top of new rows reaches the same element the table
 * draws.
 */
export const WORKSPACE_TABLE_SCROLL_SLOT = "workspace-table-scroll";

/** A standalone table's box in its page: the body's height. */
export const WORKSPACE_TABLE_FRAME_CLASS = "relative h-full flex-1";

/** A standalone table's scroller: rows and columns scroll together. */
export const WORKSPACE_TABLE_SCROLL_CLASS =
  "scrollbar-subtle h-full overflow-auto";

// Let the last row scroll past the floating controls without moving the header.
export const SELECTION_SCROLL_CLEARANCE = "pb-20 scroll-pb-20";

/** The grid itself: header rows over body rows, at the table's type size. */
export const WORKSPACE_TABLE_GRID_CLASS = "relative flex flex-col text-sm";

export const WorkspaceGridRow = ({
  className,
  style,
  ...props
}: React.ComponentProps<"div">) => (
  <div
    className={cn("group/row relative isolate grid border-none", className)}
    data-slot="workspace-grid-row"
    role="row"
    style={{
      gridTemplateColumns: WORKSPACE_TABLE_COLUMNS_VAR,
      ...style,
    }}
    {...props}
  />
);

export const WorkspaceGridHead = ({
  className,
  ...props
}: React.ComponentProps<"div">) => (
  <div
    className={cn(
      "group/table-head bg-background text-foreground hover:bg-background after:bg-border relative z-0 grid items-center overflow-visible border-e px-0 text-start font-semibold whitespace-nowrap after:pointer-events-none after:absolute after:inset-x-0 after:-bottom-px after:z-20 after:h-px",
      TOOLBAR_ROW_HEIGHT,
      className,
    )}
    data-slot="workspace-grid-head"
    role="columnheader"
    {...props}
  />
);

const containedCellHandler = <
  E extends { currentTarget: unknown; target: unknown },
>(
  handler: ((event: E) => void) | undefined,
) => (handler === undefined ? undefined : containedEventHandler(handler));

/**
 * A cell hosts the row's menu and the dialogs it opens, which portal out of
 * the cell's DOM but stay inside its React tree. React bubbles their events
 * into the cell, so a cell handler would read a click on a menu item or in a
 * dialog as a click on the cell. The cell owns that boundary: the click,
 * pointer, mouse, touch, focus and key-down handlers it is given only see
 * events from its own DOM subtree. Blur is left alone: its target is the
 * element losing focus, so a handler compares `relatedTarget` itself. A
 * right-click handler goes through the row's own contained handler instead.
 */
const containPortalEvents = ({
  onClick,
  onClickCapture,
  onDoubleClick,
  onFocus,
  onKeyDown,
  onMouseDown,
  onMouseUp,
  onPointerDown,
  onPointerDownCapture,
  onPointerUp,
  onTouchEnd,
  onTouchStart,
  ...props
}: React.ComponentProps<"div">): React.ComponentProps<"div"> => ({
  ...props,
  onClick: containedCellHandler(onClick),
  onClickCapture: containedCellHandler(onClickCapture),
  onDoubleClick: containedCellHandler(onDoubleClick),
  onFocus: containedCellHandler(onFocus),
  onKeyDown: containedCellHandler(onKeyDown),
  onMouseDown: containedCellHandler(onMouseDown),
  onMouseUp: containedCellHandler(onMouseUp),
  onPointerDown: containedCellHandler(onPointerDown),
  onPointerDownCapture: containedCellHandler(onPointerDownCapture),
  onPointerUp: containedCellHandler(onPointerUp),
  onTouchEnd: containedCellHandler(onTouchEnd),
  onTouchStart: containedCellHandler(onTouchStart),
});

export const WorkspaceGridCell = ({
  className,
  ...props
}: React.ComponentProps<"div">) => (
  <div
    className={cn(
      "group/cell-content bg-background relative z-0 h-auto overflow-hidden border-e border-b p-2 whitespace-nowrap group-hover/row:bg-[color-mix(in_srgb,var(--color-foreground)_4%,var(--color-background))] group-data-[active]/row:bg-[color-mix(in_srgb,var(--color-foreground)_4%,var(--color-background))] group-data-[drop-target]/row:bg-[color-mix(in_srgb,var(--color-primary)_10%,var(--color-background))] group-data-[state=selected]/row:bg-[color-mix(in_srgb,var(--color-info)_10%,var(--color-background))] group-data-[state=selected]/row:group-hover/row:bg-[color-mix(in_srgb,var(--color-info)_15%,var(--color-background))]",
      TOOLBAR_ROW_MIN_HEIGHT,
      className,
    )}
    data-slot="workspace-grid-cell"
    role="gridcell"
    {...containPortalEvents(props)}
  />
);

/** The grid's column count (its `aria-colcount`), for a cell across them. */
const WorkspaceGridColumnCountContext = createContext<number | undefined>(
  undefined,
);

export const WorkspaceGridColumnCountProvider =
  WorkspaceGridColumnCountContext.Provider;

/**
 * A cell across every column of its row: it spans the grid's tracks and says
 * so to assistive tech, from the column count the grid itself announces.
 */
export const WorkspaceGridSpanCell = ({
  style,
  ...props
}: Omit<React.ComponentProps<"div">, "aria-colindex" | "aria-colspan">) => {
  const columnCount = useContext(WorkspaceGridColumnCountContext);
  return (
    <WorkspaceGridCell
      {...props}
      aria-colindex={1}
      aria-colspan={columnCount}
      style={{ gridColumn: "1 / -1", ...style }}
    />
  );
};

export const WorkspaceGridFillerCell = ({
  className,
  ...props
}: React.ComponentProps<"div">) => (
  <WorkspaceGridCell
    aria-hidden="true"
    className={cn("border-e-0 p-0", className)}
    role="presentation"
    {...props}
  />
);
