import type * as React from "react";

import { ArrowDownIcon, ArrowUpIcon } from "../icons";
import { cn } from "../lib/utils";
import { buttonFaceClassName } from "./control-face";
import { InlineSkeleton } from "./skeleton";
import {
  PROSE_CELL_CLASS,
  resolveTableAlign,
  TABLE_ALIGN_CLASS,
  TableCellFace,
} from "./table-cell";
import type { TableAlign, TableTone } from "./table-cell";
import { TRUNCATED_TEXT_LINES_CLASS } from "./truncated-text-face";

/**
 * How far cells pad their content from the column edges.
 *
 * `card` pads 16px, the inset of a card's header and body, so a table set
 * directly inside a bordered card lines its columns up with the card's title.
 */
type TableInset = "default" | "card";

/**
 * Who scrolls a table wider or taller than its box. `self` wraps it in its own
 * horizontal scroller. `parent` renders the bare table for a page that already
 * scrolls it (a `ScrollArea`, a scrolling pane): a scroller of its own would
 * become the reference box of a sticky header and stop it from sticking.
 */
type TableScroll = "self" | "parent";

/**
 * How tightly a table sets its cells.
 *
 * `default` is a data table: padded cells on one line, rows that light up
 * under the pointer. `compact` is a small reading table inside a card or a
 * review (a term set against a standard, a presence matrix): cells sit at
 * text leading with no side padding, headings keep a trailing gap so a
 * right-aligned heading never touches the next column, values wrap, and rows
 * do not highlight because nothing in them is a row-wide target. A row
 * header (`<TableHead scope="row">`) in a compact body reads as the row's
 * first cell rather than as a column heading.
 *
 * `prose` is a table of sentences read across columns (an AI answer's
 * comparison, a clause review): ruled columns and rows, cells padded and set
 * at reading leading from their top, a quiet header in normal weight, and a
 * first column wide enough to hold a few words per line. Its cells wrap or
 * stay on one line as `cellText` says.
 */
type TableDensity = "default" | "compact" | "prose";

/**
 * How a `prose` table sets long cell text: `wrap` breaks it over lines,
 * `single-line` keeps every cell on one line and leaves the table wider than
 * its box for the scroller around it.
 */
type TableCellText = "wrap" | "single-line";

type TableProps = React.ComponentProps<"table"> & {
  cellText?: TableCellText;
  density?: TableDensity;
  inset?: TableInset;
  scroll?: TableScroll;
};

const Table = ({
  cellText = "wrap",
  className,
  density = "default",
  inset = "default",
  scroll = "self",
  ...props
}: TableProps) => {
  const table = (
    <table
      className={cn(
        "w-full caption-bottom text-sm in-data-[slot=frame]:border-separate in-data-[slot=frame]:border-spacing-0",
        // Separate borders: a sticky header keeps only the borders its own
        // cells draw.
        density === "prose" && "border-separate border-spacing-0",
        className,
      )}
      data-cell-text={cellText}
      data-density={density}
      data-inset={inset}
      data-slot="table"
      {...props}
    />
  );
  if (scroll === "parent") {
    return table;
  }
  return (
    <div
      className="relative w-full overflow-x-auto"
      data-slot="table-container"
    >
      {table}
    </div>
  );
};

type TableHeaderProps = React.ComponentProps<"thead"> & {
  /**
   * `muted` lays the header row on a muted band, separating it from the rows
   * of a long list.
   */
  surface?: "plain" | "muted";
  /**
   * Keeps the header in view while the rows scroll under it, on a translucent
   * muted band. The table must scroll with its parent (`scroll="parent"`).
   */
  sticky?: boolean;
};

const TableHeader = ({
  className,
  surface = "plain",
  sticky = false,
  ...props
}: TableHeaderProps) => (
  <thead
    className={cn(
      "[&_tr]:border-b in-data-[slot=frame]:**:[th]:h-9 in-data-[density=prose]:*:[tr]:hover:bg-transparent in-data-[slot=frame]:*:[tr]:border-none in-data-[slot=frame]:*:[tr]:hover:bg-transparent",
      surface === "muted" && "bg-muted/50",
      sticky && "bg-muted/80 sticky top-0 z-10 backdrop-blur",
      // A prose header is opaque: wrapped rows scrolling under it would
      // otherwise read through the band.
      sticky &&
        "in-data-[density=prose]:bg-card in-data-[density=prose]:backdrop-blur-none",
      className,
    )}
    data-slot="table-header"
    {...props}
  />
);

const TableBody = ({ className, ...props }: React.ComponentProps<"tbody">) => (
  <tbody
    className={cn(
      "in-data-[slot=frame]:*:[tr]:*:[td]:bg-background in-data-[slot=frame]:*:[tr]:data-[state=selected]:*:[td]:bg-muted/72 relative before:pointer-events-none before:absolute before:inset-px before:rounded-[calc(var(--radius-xl)-1px)] before:shadow-[0_1px_--theme(--color-black/4%)] not-in-data-[slot=frame]:before:hidden in-data-[slot=frame]:rounded-xl in-data-[slot=frame]:shadow-xs/5 dark:before:shadow-[0_-1px_--theme(--color-white/8%)] [&_tr:last-child]:border-0 in-data-[slot=frame]:*:[tr]:border-0 in-data-[slot=frame]:*:[tr]:*:[td]:border-b in-data-[slot=frame]:*:[tr]:*:[td]:bg-clip-padding in-data-[slot=frame]:*:[tr]:first:*:[td]:first:rounded-ss-xl in-data-[slot=frame]:*:[tr]:*:[td]:first:border-s in-data-[slot=frame]:*:[tr]:first:*:[td]:border-t in-data-[slot=frame]:*:[tr]:last:*:[td]:last:rounded-ee-xl in-data-[slot=frame]:*:[tr]:*:[td]:last:border-e in-data-[slot=frame]:*:[tr]:first:*:[td]:last:rounded-se-xl in-data-[slot=frame]:*:[tr]:last:*:[td]:first:rounded-es-xl in-data-[slot=frame]:*:[tr]:hover:*:[td]:bg-transparent",
      className,
    )}
    data-slot="table-body"
    {...props}
  />
);

const TableFooter = ({
  className,
  ...props
}: React.ComponentProps<"tfoot">) => (
  <tfoot
    className={cn(
      "bg-muted/72 border-t font-medium in-data-[slot=frame]:border-none in-data-[slot=frame]:bg-transparent in-data-[slot=frame]:*:[tr]:hover:bg-transparent [&>tr]:last:border-b-0",
      className,
    )}
    data-slot="table-footer"
    {...props}
  />
);

const TableRow = ({
  className,
  tone = "default",
  ...props
}: React.ComponentProps<"tr"> & { tone?: TableTone | undefined }) => (
  <tr
    className={cn(
      "hover:bg-muted/72 data-[state=selected]:bg-muted/72 border-b in-data-[density=compact]:hover:bg-transparent in-data-[slot=frame]:hover:bg-transparent in-data-[slot=frame]:data-[state=selected]:bg-transparent",
      tone === "muted" && "text-muted-foreground",
      className,
    )}
    data-slot="table-row"
    {...props}
  />
);

// The obsolete `align` attribute of th/td gives way to the alignment prop.
type TableHeadProps = Omit<React.ComponentProps<"th">, "align"> & {
  align?: TableAlign | undefined;
  /**
   * Heads a column of figures: tabular numerals, like its cells, set to the
   * end unless `align` says otherwise.
   */
  numeric?: boolean | undefined;
};

const TableHead = ({
  className,
  align,
  numeric = false,
  ...props
}: TableHeadProps) => (
  <th
    className={cn(
      "text-muted-foreground h-10 px-2.5 align-middle leading-none font-medium whitespace-nowrap in-data-[inset=card]:px-4 has-[[role=checkbox]]:w-px has-[[role=checkbox]]:pe-0",
      "in-data-[density=compact]:h-auto in-data-[density=compact]:px-0 in-data-[density=compact]:py-1 in-data-[density=compact]:pe-3 in-data-[density=compact]:text-xs",
      "in-data-[density=compact]:[tbody_&]:py-1.5 in-data-[density=compact]:[tbody_&]:text-sm in-data-[density=compact]:[tbody_&]:leading-6 in-data-[density=compact]:[tbody_&]:font-normal in-data-[density=compact]:[tbody_&]:whitespace-normal in-data-[density=compact]:[tbody_&]:text-inherit",
      PROSE_CELL_CLASS,
      "in-data-[density=prose]:[thead_&]:bg-muted in-data-[density=prose]:font-normal",
      TABLE_ALIGN_CLASS[resolveTableAlign(align, numeric) ?? "start"],
      numeric && "tabular-nums",
      className,
    )}
    data-slot="table-head"
    {...props}
  />
);

const TableCaption = ({
  className,
  ...props
}: React.ComponentProps<"caption">) => (
  <caption
    className={cn(
      "text-muted-foreground mt-4 text-sm in-data-[slot=frame]:my-4",
      className,
    )}
    data-slot="table-caption"
    {...props}
  />
);

type SortDirection = "asc" | "desc" | null;

/** A sortable head's `aria-sort` for its direction. */
const ariaSortOf = (
  direction: SortDirection,
): "ascending" | "descending" | "none" => {
  if (direction === "asc") {
    return "ascending";
  }
  if (direction === "desc") {
    return "descending";
  }
  return "none";
};

/** The arrow after a sorted head's label; nothing for an unsorted one. */
const SortDirectionIcon = ({ direction }: { direction: SortDirection }) => {
  if (direction === "asc") {
    return <ArrowUpIcon className="size-3" />;
  }
  if (direction === "desc") {
    return <ArrowDownIcon className="size-3" />;
  }
  return null;
};

/** A head's label and the control after it, on one line. */
const HEAD_CONTENT_CLASS = "inline-flex items-center gap-1";

/** The arrow's slot, held open so a label never moves as the sort flips. */
const SORT_ICON_SLOT_CLASS = "inline-flex w-3 shrink-0 justify-center";

/**
 * A sortable head's button: a quiet button whose inline padding equals the
 * head's, pulled back by a negative margin so the label lines up with the
 * cells and the button never reaches past the table's edge. In an
 * end-aligned (numeric) column the arrow sits before the label.
 *
 * The head's content box shrink-wraps the button's margin box, which the
 * negative margin makes one padding narrower than the button. A button capped
 * at `max-w-full` of that box would cut its label by that padding however
 * wide the column is, so the cap adds the padding back.
 */
const sortableHeadButtonClassName = (endAligned: boolean): string =>
  cn(
    "max-w-[calc(100%+--spacing(2.5))] min-w-0 gap-1 border-x-0 px-2.5",
    endAligned ? "-me-2.5 flex-row-reverse" : "-ms-2.5",
  );

/** A head's label before its page has loaded: the cut line it sits on. */
const TableHeadLabel = ({ children }: { children: React.ReactNode }) => (
  <span className={TRUNCATED_TEXT_LINES_CLASS[1]} data-slot="truncated-text">
    {children}
  </span>
);

type SortableHeadFaceProps = Omit<TableHeadProps, "children" | "onClick"> & {
  children: React.ReactNode;
  sortDirection?: SortDirection;
  /** Drawn next to the label, where the head's trailing control goes. */
  trailing?: React.ReactNode;
};

/**
 * A sortable head before its page has loaded: the label in the sort button's
 * face and the arrow in its slot, with no behaviour.
 */
const SortableHeadFace = ({
  align,
  children,
  numeric = false,
  sortDirection = null,
  trailing,
  ...props
}: SortableHeadFaceProps) => (
  <TableHead
    align={align}
    aria-sort={ariaSortOf(sortDirection)}
    numeric={numeric}
    {...props}
    // After the spread: a wider props object could carry a handler through
    // it, and a face is not something to click.
    onClick={undefined}
  >
    <span className={HEAD_CONTENT_CLASS}>
      <span
        aria-hidden="true"
        className={cn(
          buttonFaceClassName({ size: "default", variant: "muted" }),
          sortableHeadButtonClassName(
            resolveTableAlign(align, numeric) === "end",
          ),
        )}
      >
        <TableHeadLabel>{children}</TableHeadLabel>
        <span className={SORT_ICON_SLOT_CLASS}>
          <SortDirectionIcon direction={sortDirection} />
        </span>
      </span>
      {trailing}
    </span>
  </TableHead>
);

type TableSkeletonColumn = {
  id: string;
  className?: string | undefined;
  align?: TableAlign | undefined;
} & ({ bar: string } | { placeholder: React.ReactNode });

const SKELETON_ROW_KEYS = [
  "a",
  "b",
  "c",
  "d",
  "e",
  "f",
  "g",
  "h",
  "i",
  "j",
  "k",
  "l",
];

/** Rows that share the table's cell geometry and its caller's column order. */
const TableSkeletonRows = ({
  columns,
  count = 5,
  rowClassName,
}: {
  columns: readonly TableSkeletonColumn[];
  /** Rows to draw, clamped to the reserved placeholder keys. */
  count?: number | undefined;
  rowClassName?: string | undefined;
}) =>
  SKELETON_ROW_KEYS.slice(0, Math.max(0, count)).map((rowKey) => (
    <TableRow aria-hidden="true" className={rowClassName} key={rowKey}>
      {columns.map((column) => (
        <TableCellFace
          align={column.align}
          className={column.className}
          key={column.id}
        >
          {"bar" in column ? (
            <span className="inline-flex h-8 items-center sm:h-7">
              <InlineSkeleton className={cn("h-3.5 max-w-full", column.bar)} />
            </span>
          ) : (
            column.placeholder
          )}
        </TableCellFace>
      ))}
    </TableRow>
  ));

export {
  HEAD_CONTENT_CLASS,
  SORT_ICON_SLOT_CLASS,
  SortableHeadFace,
  SortDirectionIcon,
  Table,
  TableBody,
  TableCaption,
  TableCellFace,
  TableFooter,
  TableHead,
  TableHeader,
  TableHeadLabel,
  TableRow,
  TableSkeletonRows,
  ariaSortOf,
  sortableHeadButtonClassName,
};
export type {
  SortDirection,
  TableAlign,
  TableCellText,
  TableDensity,
  TableHeadProps,
  TableHeaderProps,
  TableInset,
  TableProps,
  TableScroll,
  TableTone,
};
