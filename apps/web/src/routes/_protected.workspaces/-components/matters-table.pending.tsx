import type { ReactNode } from "react";

import { ButtonFace } from "@stll/ui/control-face";
import { FilterIcon } from "@stll/ui/icons";
import { ListSurface } from "@stll/ui/list-shell";
import { Skeleton } from "@stll/ui/skeleton";
import {
  HEAD_CONTENT_CLASS,
  SortableHeadFace,
  Table,
  TableBody,
  TableCellFace,
  TableHead,
  TableHeader,
  TableHeadLabel,
  TableRow,
} from "@stll/ui/table-shell";
import { cn } from "@stll/ui/utils";

import { PendingText } from "@/components/pending-text";
import type { MattersColumnId, MattersSortKey } from "@/lib/workspaces/types";
import {
  isFilterableColumnId,
  MATTERS_SORT_LABEL_KEYS,
} from "@/lib/workspaces/types";
import { MATTERS_COLUMN_LABEL_KEYS } from "@/routes/_protected.workspaces/-hooks/matters-labels.logic";

import { CLIENT_GROUP_BAND_CLASS } from "./client-group-section.pending";

/** A column of the matters table: its width, and the sort its head sets. */
type MattersTableColumn = {
  id: MattersColumnId | "name";
  widthPx: number;
  /** The sort the head toggles; `null` for a head that does not sort. */
  sortKey: MattersSortKey | null;
};

/**
 * The matters table's columns in order, the one model the loaded table and
 * its loading view both read. The name always shows; the member hides the
 * others.
 */
const MATTERS_TABLE_COLUMNS = [
  { id: "name", sortKey: "name", widthPx: 300 },
  { id: "client", sortKey: "clientName", widthPx: 190 },
  { id: "reference", sortKey: "reference", widthPx: 120 },
  { id: "entityCount", sortKey: "entityCount", widthPx: 126 },
  { id: "team", sortKey: null, widthPx: 110 },
  { id: "lastActivityAt", sortKey: "lastActivityAt", widthPx: 140 },
  { id: "createdAt", sortKey: "createdAt", widthPx: 120 },
] as const satisfies readonly MattersTableColumn[];

/** One of the table's columns, as the model lists it. */
export type MattersTableColumnEntry = (typeof MATTERS_TABLE_COLUMNS)[number];

export type MattersTableColumnId = MattersTableColumnEntry["id"];

/** The member's sort, as the heads show it. */
export type MattersTableSort = { key: MattersSortKey; desc: boolean };

/** The columns the member shows, in the table's order. */
export const visibleMattersTableColumns = (
  hiddenColumns: readonly MattersColumnId[],
  grouped: boolean,
): readonly MattersTableColumnEntry[] =>
  MATTERS_TABLE_COLUMNS.filter(
    (column) =>
      column.id === "name" ||
      ((!grouped || column.id !== "client") &&
        !hiddenColumns.includes(column.id)),
  );

type MattersTableShellProps = {
  columns: readonly MattersTableColumn[];
  /** The head cells, one per column. */
  header: ReactNode;
  /** The heads as text, for a screen reader where the page is too narrow to
   *  show `header`: its sort and filter controls live in the toolbar there. */
  narrowHeader?: ReactNode;
  grouped?: boolean;
  /** The rows. */
  children: ReactNode;
};

/**
 * The matters table's one layout, drawn by both phases: the frame, the
 * horizontal scroller, the fixed column widths, the header row and the body.
 * The loaded table fills it with sortable heads and the matters; the loading
 * view with the heads' faces and placeholder rows.
 */
export const MattersTableShell = ({
  children,
  columns,
  header,
  narrowHeader,
  grouped = false,
}: MattersTableShellProps) => (
  <ListSurface>
    <div className="overflow-x-auto">
      <Table
        scroll="parent"
        className="table-fixed @3xl/matters-page:min-w-(--table-width)"
        style={{
          "--table-width": `${String(columns.reduce((sum, column) => sum + column.widthPx, 44))}px`,
        }}
      >
        <colgroup>
          {columns.map((column) => (
            <col
              key={column.id}
              className={cn(matterColumnClass(column.id))}
              style={
                column.id === "name"
                  ? undefined
                  : {
                      "--column-width": `${String(column.widthPx)}px`,
                    }
              }
            />
          ))}
          <col className="w-10 @3xl/matters-page:w-11" />
        </colgroup>
        <TableHeader
          className={cn(grouped ? "sr-only" : "@max-3xl/matters-page:sr-only")}
        >
          <TableRow className={cn(!grouped && "@max-3xl/matters-page:hidden")}>
            {header}
            <TableHead />
          </TableRow>
          {narrowHeader !== undefined && (
            <TableRow className="@3xl/matters-page:hidden">
              {narrowHeader}
              <TableHead />
            </TableRow>
          )}
        </TableHeader>
        <TableBody>{children}</TableBody>
      </Table>
    </div>
  </ListSurface>
);

const matterColumnClass = (id: MattersTableColumnId) => {
  if (id === "name") {
    return undefined;
  }
  return id === "lastActivityAt"
    ? "w-20 @3xl/matters-page:w-(--column-width)"
    : "@max-3xl/matters-page:hidden @3xl/matters-page:w-(--column-width)";
};

export const matterCellClass = (id: MattersTableColumnId) => {
  if (id === "name") {
    return "h-16 @3xl/matters-page:h-14";
  }
  return id === "lastActivityAt"
    ? "text-end @max-3xl/matters-page:px-0 @max-3xl/matters-page:text-xs @max-3xl/matters-page:leading-normal @max-3xl/matters-page:whitespace-normal"
    : "@max-3xl/matters-page:hidden";
};

/** A head's class: the trigger after its label shows while the head is hovered. */
// End alignment puts the sort arrow first. Move the trailing filter
// before it too, so it never offsets the label from the values below.
// A head leaves with its column's cells: a grouped table keeps its heads for
// screen readers, which match each cell to the head at the same position.
export const matterHeadClass = (id: MattersTableColumnId) =>
  cn(
    "group/header",
    id === "lastActivityAt" && "[&>span]:flex-row-reverse",
    id !== "name" && id !== "lastActivityAt" && "@max-3xl/matters-page:hidden",
  );

/**
 * The column filter's place after a filterable head's label, which the
 * loaded head fills with its trigger (shown on hover, or while a filter is
 * set), so the label does not move when it arrives.
 */
const ColumnFilterPending = () => (
  <ButtonFace
    className="opacity-0 pointer-coarse:opacity-64"
    size="icon-2xs"
    variant="muted"
  >
    <FilterIcon className="size-3 opacity-100" />
  </ButtonFace>
);

/** The direction a head shows for the member's sort. */
const sortDirectionFor = (
  sortKey: MattersSortKey,
  sort: MattersTableSort | undefined,
): "asc" | "desc" | null => {
  if (sort === undefined || sort.key !== sortKey) {
    return null;
  }
  return sort.desc ? "desc" : "asc";
};

/**
 * The header row while the matters load: each head's label (and the sort it
 * shows) in its face, the filter trigger's place kept. `sort` is the
 * member's sort, `undefined` while it is not read yet.
 */
const MattersTableHeadPending = ({
  columns,
  sort,
}: {
  columns: readonly MattersTableColumnEntry[];
  sort: MattersTableSort | undefined;
}) =>
  columns.map((column) => {
    const trailing = isFilterableColumnId(column.id) ? (
      <ColumnFilterPending />
    ) : null;
    if (column.sortKey === null) {
      return (
        <TableHead className={cn(matterHeadClass(column.id))} key={column.id}>
          <span className={HEAD_CONTENT_CLASS}>
            <TableHeadLabel>
              <PendingText
                barClassName="w-12"
                id={MATTERS_COLUMN_LABEL_KEYS[column.id]}
              />
            </TableHeadLabel>
            {trailing}
          </span>
        </TableHead>
      );
    }
    return (
      <SortableHeadFace
        align={column.id === "lastActivityAt" ? "end" : "start"}
        className={cn(matterHeadClass(column.id))}
        key={column.id}
        sortDirection={sortDirectionFor(column.sortKey, sort)}
        trailing={trailing}
      >
        <PendingText
          barClassName="w-14"
          id={MATTERS_SORT_LABEL_KEYS[column.sortKey]}
        />
      </SortableHeadFace>
    );
  });

/** A bar on a cell's line of text, at that line's height. */
const CellLineBar = ({ className }: { className: string }) => (
  <span className="flex h-3.5 items-center">
    <Skeleton className={className} />
  </span>
);

/** What a column's cell draws while its matter loads. */
const MattersCellPending = ({
  columnId,
}: {
  columnId: MattersTableColumnId;
}) => {
  if (columnId === "name") {
    return (
      <div className="flex min-w-0 items-center gap-2">
        <Skeleton className="size-6 shrink-0 rounded-sm" />
        <CellLineBar className="h-3 w-2/5" />
      </div>
    );
  }
  if (columnId === "team") {
    return (
      <div className="flex min-w-0 justify-end sm:justify-start">
        <div className="flex items-center -space-x-1">
          <Skeleton className="size-5 rounded-full sm:size-6" />
          <Skeleton className="size-5 rounded-full sm:size-6" />
          <Skeleton className="size-5 rounded-full sm:size-6" />
        </div>
      </div>
    );
  }
  if (columnId === "entityCount") {
    return <CellLineBar className="h-3 w-6" />;
  }
  // The client, the reference and the dates: one line of text.
  return <CellLineBar className="h-3 w-3/5" />;
};

/** Placeholder rows, about a screen of them. */
const MATTERS_TABLE_ROW_PENDING_KEYS = Array.from(
  { length: 8 },
  (_, slot) => `row-${String(slot)}`,
);

/** The table's rows while the matters load, one cell per shown column. */
const MattersTableRowsPending = ({
  columns,
  grouped,
}: {
  grouped: boolean;
  columns: readonly MattersTableColumnEntry[];
}) =>
  MATTERS_TABLE_ROW_PENDING_KEYS.slice(0, grouped ? 3 : undefined).map(
    (rowKey) => (
      <TableRow aria-hidden="true" key={rowKey}>
        {columns.map((column) => (
          <TableCellFace
            key={column.id}
            className={cn(matterCellClass(column.id))}
          >
            <MattersCellPending columnId={column.id} />
          </TableCellFace>
        ))}
        <TableCellFace />
      </TableRow>
    ),
  );

/**
 * The matters table while the matters load: the member's columns at their
 * widths, the heads in their faces and placeholder rows.
 */
export const MattersTablePending = ({
  grouped,
  hiddenColumns,
  sort,
}: {
  grouped: boolean;
  hiddenColumns: readonly MattersColumnId[];
  sort: MattersTableSort;
}) => {
  const columns = visibleMattersTableColumns(hiddenColumns, grouped);
  const table = (
    <MattersTableShell
      grouped={grouped}
      columns={columns}
      header={<MattersTableHeadPending columns={columns} sort={sort} />}
    >
      <MattersTableRowsPending grouped={grouped} columns={columns} />
    </MattersTableShell>
  );
  if (!grouped) {
    return table;
  }
  return ["first", "second"].map((key) => (
    <div key={key} className="group/client-section" aria-hidden="true">
      <div className={cn(CLIENT_GROUP_BAND_CLASS, "border-b-0")}>
        <Skeleton className="size-5" />
        <Skeleton className="h-3 w-28" />
      </div>
      {table}
    </div>
  ));
};
