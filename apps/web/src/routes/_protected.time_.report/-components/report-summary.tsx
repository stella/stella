import { Link } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import type { TimeEntryReport } from "@stll/api-contract/time-entry-report";
import { Button } from "@stll/ui/button";

import { formatCurrencyCompact } from "@/components/billing/format-currency";
import { useFormatter } from "@/i18n/formatting-context";
import { formatMinutes } from "@/lib/workspaces/format-duration";

import { COMPARISON_LABELS, REPORT_LABELS } from "./report-labels.logic";
import type { ReportFilter } from "./report-query";
import { isFinished, leadsToApprovals } from "./report.logic";
import type { ReportPeriod } from "./report.logic";
import { ReportFigure, ReportSummaryFrame } from "./report.pending";

type ReportSummaryProps = {
  data: TimeEntryReport;
  filter: ReportFilter;
  period: ReportPeriod;
  today: string;
};

/** What the page is opened for: the time the team recorded, the money still to
 *  invoice from it, and the entries that wait for a decision. */
export const ReportSummary = ({
  data,
  filter,
  period,
  today,
}: ReportSummaryProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const { current, previous } = data.summary;
  const share =
    current.billableMinutes === 0
      ? null
      : t(REPORT_LABELS.billableShare, {
          share: format.number(
            current.billableMinutes / current.recordedMinutes,
            {
              style: "percent",
              maximumFractionDigits: 0,
            },
          ),
        });
  // Half a week always loses against a whole one, so only a finished period
  // is compared.
  const change =
    isFinished(filter, today) && previous.recordedMinutes > 0
      ? current.recordedMinutes - previous.recordedMinutes
      : 0;
  const { more, less } = COMPARISON_LABELS[period];
  // The button names the viewer's own entries; without it the line names all.
  const waiting = leadsToApprovals(period)
    ? {
        count: current.pendingWithOthers,
        label: REPORT_LABELS.waitingForOthers,
      }
    : { count: current.pendingEntries, label: REPORT_LABELS.waiting };
  // Null for a viewer who may not see amounts.
  const money = current.unbilledValues?.filter(({ value }) => value > 0);
  return (
    <ReportSummaryFrame
      figures={
        <>
          <ReportFigure
            value={formatMinutes(current.recordedMinutes)}
            captions={[
              [
                t(REPORT_LABELS.recordedBy, { count: current.activeMembers }),
                share,
              ]
                .filter((text) => text !== null)
                .join(" · "),
              change === 0
                ? null
                : t(change > 0 ? more : less, {
                    duration: formatMinutes(Math.abs(change)),
                  }),
              waiting.count === 0
                ? null
                : t(waiting.label, { count: waiting.count }),
            ]}
          />
          {money?.map(({ currency, value }) => (
            <ReportFigure
              key={currency}
              value={formatCurrencyCompact(value, currency)}
              captions={[t(REPORT_LABELS.notInvoiced)]}
            />
          ))}
        </>
      }
      action={
        <ReviewAction
          count={reviewableEntriesOf(data, period)}
          date={filter.from}
        />
      }
    />
  );
};

/** How many entries the button offers to review. */
export const reviewableEntriesOf = (
  { summary }: TimeEntryReport,
  period: ReportPeriod,
): number => (leadsToApprovals(period) ? summary.reviewableEntries : 0);

type ReviewActionProps = {
  count: number;
  /** A day of the week to review. */
  date: string;
};

export const ReviewAction = ({ count, date }: ReviewActionProps) => {
  const t = useTranslations();
  return count === 0 ? null : (
    <Button render={<Link to="/time/approvals" search={{ date }} />}>
      {t(REPORT_LABELS.review, { count })}
    </Button>
  );
};
