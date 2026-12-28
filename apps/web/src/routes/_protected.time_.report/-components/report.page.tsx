import type { ReactNode } from "react";

import { useQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { Temporal } from "@stll/time";
import { Tabs, TabsList, TabsTrigger } from "@stll/ui/tabs";

import { plainDateEpoch } from "@/components/billing/format-plain-date";
import { MONTH_AND_YEAR } from "@/components/billing/month.logic";
import { PeriodNavigator } from "@/components/billing/period-navigator";
import { useListDate } from "@/components/billing/use-list-date";
import { todayIn } from "@/components/billing/work-week.logic";
import { DatePickerPopover } from "@/components/date-picker-popover";
import { EmptyPeriod } from "@/components/empty-period";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { useFormatter } from "@/i18n/formatting-context";
import { detached } from "@/lib/detached";
import { useDayReading } from "@/lib/organization/day-reading";
import type { DayReading } from "@/lib/organization/day-reading";
import { queryView, queryViewError } from "@/lib/query-view.logic";

import { PERIOD_LABELS, REPORT_LABELS } from "./report-labels.logic";
import {
  type ReportFilter,
  timeReportOptions,
  type TimeReportResult,
} from "./report-query";
import {
  ReportSummary,
  reviewableEntriesOf,
  ReviewAction,
} from "./report-summary";
import { ReportTable } from "./report-table";
import {
  isReportPeriod,
  REPORT_PERIODS,
  type ReportPeriod,
  reportRange,
  resolveReportSearch,
  shiftReportRange,
} from "./report.logic";
import {
  ReportFiguresSkeleton,
  ReportShell,
  ReportSummaryFrame,
} from "./report.pending";

const routeApi = getRouteApi("/_protected/time_/report");

/** /time/report: the report the search names, in the person's own zone. */
export const TimeReportPage = () => {
  const search = routeApi.useSearch({ select: (value) => value });
  const { organizationId, userId, timezoneId } = routeApi.useRouteContext({
    select: (context) => ({
      organizationId: context.user.activeOrganizationId,
      userId: context.user.id,
      timezoneId: context.user.timezoneId,
    }),
  });
  const navigate = routeApi.useNavigate();
  const { filter, period } = resolveReportSearch(search, todayIn(timezoneId));
  return (
    <ReportPage
      organizationId={organizationId}
      userId={userId}
      timezoneId={timezoneId}
      filter={filter}
      period={period}
      onChange={(next, nextPeriod) =>
        detached(
          navigate({ search: { ...next, period: nextPeriod } }),
          "time-report.navigate",
        )
      }
    />
  );
};

const ReportPage = ({
  organizationId,
  userId,
  timezoneId,
  filter,
  period,
  onChange,
}: {
  organizationId: string;
  userId: string;
  timezoneId: string;
  filter: ReportFilter;
  period: ReportPeriod;
  onChange: (filter: ReportFilter, period: ReportPeriod) => void;
}) => {
  const view = queryView(
    useQuery(timeReportOptions(organizationId, userId, filter)),
  );
  return (
    <ReportLayout
      data={view.type === "items" ? view.items : undefined}
      failed={view.type === "error"}
      feedback={
        queryViewError(view) === undefined ? undefined : (
          <QueryViewFeedback view={view} />
        )
      }
      timezoneId={timezoneId}
      filter={filter}
      period={period}
      onChange={onChange}
    />
  );
};

type ReportLayoutProps = {
  data: TimeReportResult | undefined;
  failed?: boolean;
  feedback?: ReactNode;
  /** The zone the page reads "today" in. */
  timezoneId: string;
  filter: ReportFilter;
  period: ReportPeriod;
  onChange: (filter: ReportFilter, period: ReportPeriod) => void;
};
export const ReportLayout = ({
  data,
  failed,
  feedback,
  timezoneId,
  filter,
  period,
  onChange,
}: ReportLayoutProps) => {
  const t = useTranslations();
  const day = useDayReading(timezoneId);
  const reviewable =
    data?.type === "report" ? reviewableEntriesOf(data.report, period) : 0;
  return (
    <ReportShell
      title={t(REPORT_LABELS.title)}
      privacy={t(REPORT_LABELS.privacy)}
      period={
        <Tabs
          value={period}
          onValueChange={(value) => {
            if (isReportPeriod(value)) {
              onChange(filterFor(value, filter), value);
            }
          }}
        >
          <TabsList aria-label={t(REPORT_LABELS.period)}>
            {REPORT_PERIODS.map((value) => (
              <TabsTrigger key={value} value={value}>
                {t(PERIOD_LABELS[value])}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      }
      navigator={
        <ReportNavigator
          filter={filter}
          period={period}
          day={day}
          onChange={(range) => onChange({ ...filter, ...range }, period)}
        />
      }
    >
      {feedback}
      {data === undefined && !failed && (
        <ReportFiguresSkeleton
          filter={filter}
          period={period}
          today={day.today}
        />
      )}
      {data?.type === "too-large" && (
        <p className="text-sm" role="status">
          {t(REPORT_LABELS.tooLargeToLoad)}
        </p>
      )}
      {data?.type === "report" && data.report.rows.length === 0 && (
        <>
          {/* An approver may have colleagues' entries to review in a week
              without time of their own. */}
          {reviewable > 0 && (
            <ReportSummaryFrame
              action={<ReviewAction count={reviewable} date={filter.from} />}
              figures={null}
            />
          )}
          <EmptyPeriod>{t(REPORT_LABELS.empty)}</EmptyPeriod>
        </>
      )}
      {data?.type === "report" && data.report.rows.length > 0 && (
        <>
          <ReportSummary
            data={data.report}
            filter={filter}
            period={period}
            today={day.today}
          />
          <ReportTable
            data={data.report}
            filter={filter}
            onChange={(next) => onChange(next, period)}
          />
        </>
      )}
    </ReportShell>
  );
};

/** The week or month around the day on show; a custom range starts from what
 *  is already there. */
const filterFor = (
  period: ReportPeriod,
  filter: ReportFilter,
): ReportFilter => {
  switch (period) {
    case "week":
      return { ...filter, ...reportRange("week", filter.from), bucket: "day" };
    case "month":
      return {
        ...filter,
        ...reportRange("month", filter.from),
        bucket: "week",
      };
    case "custom":
      return filter;
    default:
      period satisfies never;
      return panic("Unhandled report period");
  }
};

type ReportNavigatorProps = {
  day: DayReading;
  filter: ReportFilter;
  period: ReportPeriod;
  onChange: (range: { from: string; to: string }) => void;
};

/** One period at a time, or the two ends of a custom one. */
const ReportNavigator = ({
  day,
  filter,
  period,
  onChange,
}: ReportNavigatorProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const listDate = useListDate();
  if (period === "custom") {
    return (
      <div className="flex items-center gap-1">
        <span className="sr-only" id="report-from">
          {t(REPORT_LABELS.from)}
        </span>
        <DatePickerPopover
          day={day}
          hideClear
          labelledBy="report-from"
          maxDate={filter.to}
          minDate={Temporal.PlainDate.from(filter.to)
            .subtract({ days: 365 })
            .toString()}
          onChange={(from) => {
            if (from) {
              onChange({ from, to: filter.to });
            }
          }}
          value={filter.from}
          variant="toolbar"
        />
        <span aria-hidden="true">–</span>
        <span className="sr-only" id="report-to">
          {t(REPORT_LABELS.to)}
        </span>
        <DatePickerPopover
          day={day}
          hideClear
          labelledBy="report-to"
          maxDate={Temporal.PlainDate.from(filter.from)
            .add({ days: 365 })
            .toString()}
          minDate={filter.from}
          onChange={(to) => {
            if (to) {
              onChange({ from: filter.from, to });
            }
          }}
          value={filter.to}
          variant="toolbar"
        />
      </div>
    );
  }
  return (
    <PeriodNavigator
      date={filter.from}
      day={day}
      label={
        period === "month"
          ? format.dateTime(plainDateEpoch(filter.from), MONTH_AND_YEAR)
          : t("timesheets.week.range", {
              start: listDate(filter.from),
              end: listDate(filter.to),
            })
      }
      next={{
        label: t("common.next"),
        onSelect: () => onChange(shiftReportRange(filter, period, 1)),
      }}
      onSelectDate={(date) => onChange(reportRange(period, date))}
      onToday={() => onChange(reportRange(period, day.today))}
      previous={{
        label: t("common.previous"),
        onSelect: () => onChange(shiftReportRange(filter, period, -1)),
      }}
    />
  );
};
