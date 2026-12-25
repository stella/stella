import { Link } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import type { TimeEntryReport } from "@stll/api-contract/time-entry-report";
import { Button } from "@stll/ui/button";

import { formatCurrencyCompact } from "@/components/billing/format-currency";
import { useFormatter } from "@/i18n/formatting-context";
import { formatMinutes } from "@/lib/workspaces/format-duration";

import { COMPARISON_LABELS, REPORT_LABELS } from "./report-labels.logic";
import type { ReportFilter } from "./report-query";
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
            { style: "percent", maximumFractionDigits: 0 },
          ),
        });
  // Half a week always loses against a whole one, so only a finished period
  // is compared.
  const change =
    filter.to < today && previous.recordedMinutes > 0
      ? current.recordedMinutes - previous.recordedMinutes
      : 0;
  // The approvals page lists one calendar week, so only a week leads there.
  const reviewable = period === "week" ? current.reviewableEntries : 0;
  const { more, less } = COMPARISON_LABELS[period];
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
              current.pendingEntries === reviewable
                ? null
                : t(REPORT_LABELS.waiting, { count: current.pendingEntries }),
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
        reviewable > 0 && (
          <Button
            render={
              <Link to="/time/approvals" search={{ date: filter.from }} />
            }
          >
            {t(REPORT_LABELS.review, { count: reviewable })}
          </Button>
        )
      }
    />
  );
};
