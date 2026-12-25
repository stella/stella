import type { ReactNode } from "react";

import { useSearch } from "@tanstack/react-router";

import type { TimeEntryReportBucket } from "@stll/api-contract/time-entry-report";
import { ButtonFace, FaceLabelPending } from "@stll/ui/control-face";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  EllipsisIcon,
} from "@stll/ui/icons";
import { ScrollArea } from "@stll/ui/scroll-area";
import { InlineSkeleton } from "@stll/ui/skeleton";
import {
  Table,
  TableBody,
  TableHead,
  TableHeader,
  TableRow,
  TableSkeletonRows,
} from "@stll/ui/table-shell";
import { cn } from "@stll/ui/utils";

import { WeekNavigatorFrame } from "@/components/billing/week-navigator.pending";
import { todayIn } from "@/components/billing/work-week.logic";
import { PendingDate, PendingText } from "@/components/pending-text";
import { WEEK_STRIP_DATE } from "@/features/my-week/week-strip.pending";
import { framePendingView } from "@/routes/-pending-view.logic";

import {
  GROUP_LABELS,
  PERIOD_LABELS,
  REPORT_LABELS,
} from "./report-labels.logic";
import type { ReportFilter } from "./report-query";
import { readReportSearch } from "./report-search.logic";
import {
  isFinished,
  leadsToApprovals,
  REPORT_CUSTOM_DATE,
  REPORT_GROUPS,
  REPORT_PERIODS,
  reportColumns,
  type ReportPeriod,
  resolveReportSearch,
  withoutFreeDays,
} from "./report.logic";

/** More columns than a week or a month has take the page's whole width. */
const WIDE_COLUMN_COUNT = 8;

/** A month as the navigator names it. */
export const REPORT_MONTH = {
  month: "long",
  year: "numeric",
  timeZone: "UTC",
} as const satisfies Intl.DateTimeFormatOptions;

/** A column's heading when it is one date; a week names both of its ends. */
export const REPORT_COLUMN_DATE = {
  day: WEEK_STRIP_DATE,
  month: { month: "short", year: "numeric", timeZone: "UTC" },
} as const satisfies Record<
  Exclude<TimeEntryReportBucket, "week">,
  Intl.DateTimeFormatOptions
>;

type ReportShellProps = {
  children: ReactNode;
  /** Moves through the periods, or holds the two ends of a custom one. */
  navigator: ReactNode;
  period: ReactNode;
  privacy: ReactNode;
  title: ReactNode;
};

/** The top bar already names the page, so its title is for screen readers. */
export const ReportShell = ({
  children,
  navigator,
  period,
  privacy,
  title,
}: ReportShellProps) => (
  <div className="flex h-full flex-col">
    <h1 className="sr-only">{title}</h1>
    <div className="flex min-h-12 flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b px-4 py-1.5">
      {period}
      {navigator}
    </div>
    <ScrollArea axis="vertical" className="min-h-0 flex-1">
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-10 px-4 py-8 has-data-wide:max-w-none">
        {children}
        <p className="text-muted-foreground text-xs">{privacy}</p>
      </div>
    </ScrollArea>
  </div>
);

/** The figures the page is opened for, and the one thing to do about them. */
export const ReportSummaryFrame = ({
  action,
  figures,
}: {
  action: ReactNode;
  figures: ReactNode;
}) => (
  <div className="flex flex-wrap items-start justify-between gap-x-12 gap-y-6">
    <div className="flex flex-wrap gap-x-16 gap-y-6">{figures}</div>
    {action}
  </div>
);

export const ReportFigure = ({
  captions,
  value,
}: {
  /** What the figure is, then what else there is to say about it. */
  captions: readonly (ReactNode | null)[];
  value: ReactNode;
}) => (
  <div className="flex flex-col gap-1">
    <p className="text-4xl font-light tracking-tight tabular-nums">{value}</p>
    {captions.map((caption, line) =>
      caption === null ? null : (
        // The lines are fixed by the caller and never reorder.
        <p
          className="text-muted-foreground text-sm tabular-nums"
          key={line === 0 ? "name" : `detail-${String(line)}`}
        >
          {caption}
        </p>
      ),
    )}
  </div>
);

type ReportColumn = {
  align?: "end";
  bar: string;
  className?: string;
  headClassName?: string;
  id: string;
  width: string;
};

export const describeReportColumns = (
  dates: readonly string[],
  bucket: TimeEntryReportBucket,
): ReportColumn[] => [
  { id: "group", bar: "w-32", width: "w-56" },
  ...dates.map(
    (date) =>
      ({
        id: date,
        align: "end",
        bar: "w-8",
        // On a phone the days stand under the name instead.
        className: "max-md:hidden",
        // A week names two dates, and two months or years when it crosses
        // them: too long for one line in most languages.
        headClassName:
          bucket === "week"
            ? "leading-tight text-balance whitespace-normal"
            : "",
        width: bucket === "week" ? "w-28" : "w-20",
      }) as const,
  ),
  { id: "total", align: "end", bar: "w-8", width: "w-20" },
];

type ReportGridFrameProps = {
  busy?: boolean;
  children: ReactNode;
  columns: readonly ReportColumn[];
  /** What a row stands for. */
  groups: ReactNode;
  header: (id: string) => ReactNode;
  menu: ReactNode;
};

export const ReportGridFrame = ({
  busy = false,
  children,
  columns,
  groups,
  header,
  menu,
}: ReportGridFrameProps) => (
  <section
    aria-busy={busy}
    className="flex min-w-0 flex-col gap-3"
    data-wide={columns.length > WIDE_COLUMN_COUNT ? "" : undefined}
  >
    <div className="flex items-center justify-between gap-3">
      {groups}
      {menu}
    </div>
    <Table className="table-fixed">
      <TableHeader>
        <TableRow>
          {columns.map(({ className, headClassName, id, width }) => (
            <TableHead
              className={cn(width, headClassName, className)}
              key={id}
              numeric={id !== "group"}
            >
              {header(id)}
            </TableHead>
          ))}
        </TableRow>
      </TableHeader>
      <TableBody>{children}</TableBody>
    </Table>
  </section>
);

/** A row of tabs before the page is there to switch. */
const TabsFace = ({ children }: { children: ReactNode }) => (
  <div
    aria-hidden="true"
    className="bg-muted text-foreground-label flex w-fit max-w-full items-center gap-x-0.5 rounded-lg p-0.5"
  >
    {children}
  </div>
);

const TabFace = ({
  children,
  selected,
}: {
  children: ReactNode;
  selected: boolean;
}) => (
  <span
    className={cn(
      "flex h-9 items-center justify-center rounded-md border border-transparent px-[calc(--spacing(2.5)-1px)] text-base font-medium whitespace-nowrap sm:h-8 sm:text-sm",
      selected && "bg-background text-foreground dark:bg-input shadow-sm/5",
    )}
  >
    {children}
  </span>
);

// Saturday and Sunday: the reader's own free days need their locale, and a
// placeholder column too many costs less than waiting for it.
const PENDING_WEEKEND: ReadonlySet<number> = new Set([0, 6]);
const NO_TOTALS: ReadonlyMap<string, number> = new Map();

type ReportFiguresSkeletonProps = {
  filter: ReportFilter;
  period: ReportPeriod;
  showDates?: boolean;
  today: string;
};

export const ReportFiguresSkeleton = ({
  filter,
  period,
  showDates = true,
  today,
}: ReportFiguresSkeletonProps) => {
  const dates = reportColumns(filter, filter.bucket);
  const columns = describeReportColumns(
    filter.bucket === "day"
      ? withoutFreeDays({
          columns: dates,
          totals: NO_TOTALS,
          weekend: PENDING_WEEKEND,
        })
      : dates,
    filter.bucket,
  );
  return (
    <>
      <ReportSummaryFrame
        action={
          leadsToApprovals(period) && (
            <ButtonFace size="default" variant="default">
              <FaceLabelPending className="w-28" />
            </ButtonFace>
          )
        }
        figures={
          <ReportFigure
            captions={[
              <FaceLabelPending className="w-44" key="name" />,
              // Only a finished period is compared with the one before.
              isFinished(filter, today) ? (
                <FaceLabelPending className="w-52" key="comparison" />
              ) : null,
            ]}
            value={<InlineSkeleton className="my-1 block h-8 w-48" />}
          />
        }
      />
      <ReportGridFrame
        busy
        columns={columns}
        groups={
          <TabsFace>
            {REPORT_GROUPS.map((value) => (
              <TabFace key={value} selected={value === filter.groupBy}>
                <PendingText id={GROUP_LABELS[value]} barClassName="w-12" />
              </TabFace>
            ))}
          </TabsFace>
        }
        menu={
          <ButtonFace size="icon" variant="ghost">
            <EllipsisIcon />
          </ButtonFace>
        }
        header={(id) => {
          switch (id) {
            case "group":
              return null;
            case "total":
              return (
                <PendingText id={REPORT_LABELS.total} barClassName="w-10" />
              );
            default:
              return filter.bucket === "week" ? (
                <PendingDate />
              ) : (
                <PendingDate
                  date={showDates ? id : undefined}
                  options={REPORT_COLUMN_DATE[filter.bucket]}
                />
              );
          }
        }}
      >
        <TableSkeletonRows columns={columns} count={4} />
      </ReportGridFrame>
    </>
  );
};

const ReportNavigatorFace = ({
  filter,
  period,
  showDates,
}: {
  filter: ReportFilter;
  period: ReportPeriod;
  showDates: boolean;
}) => {
  const from = showDates ? filter.from : undefined;
  const to = showDates ? filter.to : undefined;
  if (period === "custom") {
    return (
      <div className="flex items-center gap-1 tabular-nums">
        <ButtonFace size="sm" variant="ghost">
          <PendingDate date={from} options={REPORT_CUSTOM_DATE} />
        </ButtonFace>
        <span aria-hidden="true">–</span>
        <ButtonFace size="sm" variant="ghost">
          <PendingDate date={to} options={REPORT_CUSTOM_DATE} />
        </ButtonFace>
      </div>
    );
  }
  return (
    <WeekNavigatorFrame
      today={
        <ButtonFace size="sm" variant="outline">
          <PendingText id="common.today" barClassName="w-9" />
        </ButtonFace>
      }
      previous={
        <ButtonFace size="icon-sm" variant="ghost">
          <DirectionalIcon className="size-4" icon={ChevronLeftIcon} />
        </ButtonFace>
      }
      range={
        <ButtonFace size="sm" variant="ghost">
          {period === "month" ? (
            <PendingDate date={from} options={REPORT_MONTH} />
          ) : (
            <>
              <PendingDate date={from} />
              <span aria-hidden="true">–</span>
              <PendingDate date={to} />
            </>
          )}
        </ButtonFace>
      }
      next={
        <ButtonFace size="icon-sm" variant="ghost">
          <DirectionalIcon className="size-4" icon={ChevronRightIcon} />
        </ButtonFace>
      }
    />
  );
};

export const TimeReportPending = framePendingView(() => {
  const search = useSearch({ strict: false, select: readReportSearch });
  const today = todayIn("UTC");
  const { filter, period } = resolveReportSearch(search, today);
  const showDates =
    search.from !== undefined &&
    (search.period !== "custom" || period === "custom");
  return (
    <ReportShell
      title={<PendingText id={REPORT_LABELS.title} />}
      privacy={<PendingText id={REPORT_LABELS.privacy} barClassName="w-56" />}
      navigator={
        <ReportNavigatorFace
          filter={filter}
          period={period}
          showDates={showDates}
        />
      }
      period={
        <TabsFace>
          {REPORT_PERIODS.map((value) => (
            <TabFace key={value} selected={value === period}>
              <PendingText id={PERIOD_LABELS[value]} barClassName="w-9" />
            </TabFace>
          ))}
        </TabsFace>
      }
    >
      <ReportFiguresSkeleton
        filter={filter}
        period={period}
        showDates={showDates}
        today={today}
      />
    </ReportShell>
  );
});
