import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { UNPRICED_TIME_ENTRY_CURRENCY } from "@stll/api-contract";
import { BidiText } from "@stll/ui/bidi-text";
import { Checkbox } from "@stll/ui/checkbox";
import { CheckboxFace } from "@stll/ui/control-face";
import { UndoIcon } from "@stll/ui/icons";

import { EntryRow } from "@/components/billing/entry-row";
import type { EntryRowFrame } from "@/components/billing/entry-row.pending";
import { formatCurrencyAmount } from "@/components/billing/format-currency";
import {
  MEDIUM_DATE,
  plainDateEpoch,
} from "@/components/billing/format-plain-date";
import { timeEntryActionLabel } from "@/components/billing/time-entry-copy.logic";
import { useListDate } from "@/components/billing/use-list-date";
import { DecisionButton } from "@/features/time-review/decision-button";
import { ReturnForm } from "@/features/time-review/return-form";
import {
  loggedTimeReason,
  reviewAmount,
  type TimeReviewRowData,
} from "@/features/time-review/time-approvals.logic";
import type { TimeReview } from "@/features/time-review/use-time-review";
import { useFormatter } from "@/i18n/formatting-context";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import { formatMinutes } from "@/lib/workspaces/format-duration";
import { organizationSettingsOptions } from "@/queries/organization-settings";
import type { OrganizationSettings } from "@/queries/organization-settings";

type TimeReviewRowProps = {
  row: TimeReviewRowData;
  review: TimeReview;
  /** Submitted rows can be approved or returned; approved ones only returned. */
  stage: "submitted" | "approved";
  /** Which context columns the surrounding grouping does not already show. */
  show: { timekeeper: boolean; matter: boolean; date: boolean };
  frame: EntryRowFrame;
};

const billingUnitOf = ({ timeMinimumUnitMinutes }: OrganizationSettings) =>
  timeMinimumUnitMinutes;

/** The logged time, and why it bills as another; null while they agree. */
const useLoggedTime = (row: TimeReviewRowData): string | null => {
  const t = useTranslations("billing.approval");
  const { activeOrganizationId, id } = useAuthenticatedUser();
  const unit = queryView(
    useQuery({
      ...organizationSettingsOptions({
        organizationId: activeOrganizationId,
        userId: id,
      }),
      select: billingUnitOf,
    }),
  );
  useQueryViewError(unit, "TimeReviewRow:billing-unit");
  const reason = loggedTimeReason(
    row,
    // A row whose unit could not be read still says what was logged.
    unit.type === "items" ? unit.items : null,
  );
  if (reason === null) {
    return null;
  }
  const duration = formatMinutes(row.durationMinutes);
  return reason === "rounded_up"
    ? t("roundedUpFrom", { duration })
    : t("loggedDuration", { duration });
};

/**
 * One entry under review: what was done, who did it and when, its billed time
 * and what that comes to, and the reviewer's decision. Returning asks for a
 * comment, which the timekeeper then sees beside the entry.
 */
export const TimeReviewRow = ({
  row,
  review,
  stage,
  show,
  frame,
}: TimeReviewRowProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const listDate = useListDate();
  const returning = review.returns.of(row.id);
  const busy = review.isPending(row.id);
  const note = review.noteOf(row);
  const amount = reviewAmount(row);
  const rate =
    row.rateAtEntry === null || row.currency === UNPRICED_TIME_ENTRY_CURRENCY
      ? null
      : row.rateAtEntry;
  const loggedTime = useLoggedTime(row);
  const details = [
    show.timekeeper ? row.timekeeperName : null,
    show.date ? listDate(row.dateWorked) : null,
    show.matter ? row.matterName : null,
    rate === null || !row.billable
      ? null
      : `${formatCurrencyAmount(rate, row.currency)}${t("billing.rates.perHour")}`,
    row.billable ? null : t("billing.nonBillable"),
    loggedTime,
  ].filter((detail) => detail !== null);
  const pricing = (() => {
    if (amount !== null) {
      return formatCurrencyAmount(amount, row.currency);
    }
    // A viewer who may not see rates gets none to miss.
    return row.billable && row.rateAtEntry !== null
      ? t("billing.rates.noRateFound")
      : undefined;
  })();

  return (
    <EntryRow
      // While a return is written, it is the row's one question.
      actions={
        returning === undefined
          ? [
              {
                label: t("billing.approval.return"),
                icon: <UndoIcon />,
                onClick: () => review.returns.begin(row),
              },
            ]
          : []
      }
      busyReason={busy ? t("common.saving") : undefined}
      decision={
        stage === "submitted" && returning === undefined ? (
          <DecisionButton
            loading={busy}
            onDecide={() => review.approve([row])}
            variant="outline"
          >
            {t("billing.approve")}
          </DecisionButton>
        ) : undefined
      }
      details={details}
      figure={formatMinutes(row.billedMinutes)}
      figureDetail={pricing}
      frame={frame}
      leading={
        stage === "submitted" &&
        (returning === undefined ? (
          <Checkbox
            aria-label={timeEntryActionLabel(
              t("billing.approval.selectEntry"),
              [
                row.timekeeperName,
                format.dateTime(plainDateEpoch(row.dateWorked), MEDIUM_DATE),
                row.narrative,
              ]
                .filter((part) => part !== null)
                .join(", "),
            )}
            checked={review.isChecked(row)}
            onCheckedChange={(value) => review.setChecked(row, value)}
          />
        ) : (
          // The words stay where they are.
          <CheckboxFace className="invisible" />
        ))
      }
      lines={3}
      note={
        <>
          {row.returnComment !== null && (
            <BidiText as="p" className="text-sm">
              {t("timesheets.week.returned", { comment: row.returnComment })}
            </BidiText>
          )}
          {note !== undefined && (
            <p className="text-destructive text-sm" role="alert">
              {note}
            </p>
          )}
        </>
      }
      panel={
        returning === undefined ? undefined : (
          <ReturnForm draft={returning} review={review} row={row} />
        )
      }
      title={row.narrative}
    />
  );
};
