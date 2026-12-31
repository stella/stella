import type { ReactNode } from "react";

import { FaceLabelPending } from "@stll/ui/control-face";
import { Heading } from "@stll/ui/heading";
import { cn } from "@stll/ui/utils";

/*
 * One recorded piece of work (time or an expense) as a row, wherever it is
 * listed: what was done leads, and its figure stands at the row's end, in one
 * column with the day's total. Both phases draw this one row.
 */

/* What the person can use in a row is `relative`: it stays above the press
 * target of the words, which covers the row. */

/** `card` boxes a row that stands alone; `plain` leaves the parting to its
 *  list. */
export type EntryRowFrame = "card" | "plain";

const ENTRY_ROW_FRAME_CLASS = {
  card: "rounded-md border px-3",
  plain: "px-4",
} as const satisfies Record<EntryRowFrame, string>;

export const entryRowClass = (frame: EntryRowFrame) =>
  cn(
    "flex min-h-12 flex-wrap items-start gap-x-3 gap-y-1.5 py-2.5 sm:items-center",
    ENTRY_ROW_FRAME_CLASS[frame],
  );

/** The column the figures share, so the controls before them line up too. */
const FIGURE_CLASS =
  "flex min-w-20 sm:min-w-28 shrink-0 flex-col items-end gap-0.5 text-sm tabular-nums";

export type EntryRowContentProps = {
  /** Selects the row. */
  leading?: ReactNode;
  /** What was done, or what the money went on. */
  title: ReactNode;
  /** One quiet line: only what sets this row apart. */
  details?: ReactNode;
  /** What went wrong, or what the person is asked for. */
  note?: ReactNode;
  /** What the person is asked for, over the full width under the row. */
  panel?: ReactNode;
  /** The row's one decision. */
  decision?: ReactNode;
  /** The row's other actions. */
  menu?: ReactNode;
  figure: ReactNode;
  /** A second figure under the first. */
  figureDetail?: ReactNode;
};

const hasLeading = (leading: ReactNode) =>
  leading !== undefined && leading !== false;

export const EntryRowContent = ({
  decision,
  details,
  figure,
  figureDetail,
  leading,
  menu,
  note,
  panel,
  title,
}: EntryRowContentProps) => (
  <>
    {hasLeading(leading) && (
      <div className="relative z-1 flex h-5 items-center sm:h-auto">
        {leading}
      </div>
    )}
    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
      <div className="text-sm">{title}</div>
      {details !== undefined && (
        <div className="text-muted-foreground text-xs">{details}</div>
      )}
      {note}
    </div>
    {decision !== undefined && (
      // A phone has no room for it beside the words: it closes the row.
      <div className="relative flex shrink-0 justify-end max-sm:order-last max-sm:basis-full">
        {decision}
      </div>
    )}
    {menu !== undefined && (
      // Level with the first line of the words.
      <div className="relative shrink-0 empty:hidden max-sm:-my-1">{menu}</div>
    )}
    <div className={FIGURE_CLASS}>
      {figure}
      {figureDetail !== undefined && (
        <span className="text-muted-foreground text-xs">{figureDetail}</span>
      )}
    </div>
    {panel !== undefined && (
      <div className="relative order-last flex basis-full gap-x-3">
        {hasLeading(leading) && (
          // Keeps the panel level with the words above it.
          <div aria-hidden="true" className="invisible" inert>
            {leading}
          </div>
        )}
        <div className="min-w-0 flex-1">{panel}</div>
      </div>
    )}
  </>
);

/** Rows parted by hairlines. */
export const EntryRows = ({ children }: { children: ReactNode }) => (
  <ul className="divide-y">{children}</ul>
);

/** One day of a period: its name and its total over the day's rows. */
export const EntryDayShell = ({
  add,
  children,
  day,
  figure,
  headingId,
}: {
  /** Adds an entry to this day. */
  add?: ReactNode;
  children: ReactNode;
  day: ReactNode;
  /** The day's total, formatted. */
  figure: ReactNode;
  headingId?: string;
}) => (
  <section aria-labelledby={headingId}>
    <div className="bg-muted-subtle flex min-h-10 items-center gap-3 border-b px-4 py-1.5">
      <Heading
        className="min-w-0 flex-1"
        id={headingId}
        level={3}
        variant="label"
      >
        {day}
      </Heading>
      {add}
      <div className={cn(FIGURE_CLASS, "font-medium")}>{figure}</div>
    </div>
    <EntryRows>{children}</EntryRows>
  </section>
);

const PENDING_DAYS = [
  { day: "a", rows: ["w-64", "w-48"] },
  { day: "b", rows: ["w-56", "w-72", "w-40"] },
] as const;

/** A period's days while they load. */
export const EntryDaysSkeleton = () =>
  PENDING_DAYS.map(({ day, rows }) => (
    <EntryDayShell
      day={<FaceLabelPending className="w-32" />}
      key={day}
      figure={<FaceLabelPending className="w-16" />}
    >
      {rows.map((width) => (
        <li className={cn(entryRowClass("plain"))} key={width}>
          <EntryRowContent
            figure={<FaceLabelPending className="w-14" />}
            title={<FaceLabelPending className={cn("max-w-full", width)} />}
          />
        </li>
      ))}
    </EntryDayShell>
  ));
