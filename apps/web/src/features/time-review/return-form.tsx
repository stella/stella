import { useTranslations } from "use-intl";

import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { Input } from "@stll/ui/input";

import { formatCurrencyAmount } from "@/components/billing/format-currency";
import { useListDate } from "@/components/billing/use-list-date";
import { DecisionButton } from "@/features/time-review/decision-button";
import {
  isOutdated,
  type ReturnDraft,
} from "@/features/time-review/return-draft.logic";
import {
  reviewAmount,
  type TimeReviewRowData,
} from "@/features/time-review/time-approvals.logic";
import type { TimeReview } from "@/features/time-review/use-time-review";
import { formatMinutes } from "@/lib/workspaces/format-duration";

type ReturnFormProps = {
  draft: ReturnDraft;
  review: TimeReview;
  row: TimeReviewRowData;
};

/**
 * Why the entry goes back: its timekeeper reads the reason beside it. The
 * reason is about the version it was begun on; another one has to be looked at
 * before it can be sent.
 */
export const ReturnForm = ({ draft, review, row }: ReturnFormProps) => {
  const t = useTranslations();
  const busy = review.isPending(row.id);
  // While a decision is on its way, the version on screen is its own doing.
  const outdated = isOutdated(draft, row) && !busy;
  return (
    <div className="mt-2 flex flex-col gap-2">
      {outdated && (
        <ChangedMeanwhile
          before={draft.about}
          now={row}
          onContinue={() => review.returns.continueWith(row)}
        />
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Input
          aria-label={t("billing.approval.returnComment")}
          autoFocus
          className="max-w-72"
          onChange={(event) => review.returns.write(row.id, event.target.value)}
          placeholder={t("billing.approval.returnComment")}
          value={draft.comment}
        />
        <DecisionButton
          disabled={outdated || draft.comment.trim() === ""}
          disabledReason={t(
            outdated
              ? "billing.approval.returnRefusals.changed"
              : "billing.approval.returnCommentRequired",
          )}
          loading={busy}
          onDecide={() => review.returnToDraft([draft.about], draft.comment)}
          variant="outline"
        >
          {t("billing.revertToDraft")}
        </DecisionButton>
        <Button
          disabled={busy}
          disabledReason={t("common.saving")}
          onClick={() => review.returns.cancel(row.id)}
          size="sm"
          variant="ghost"
        >
          {t("common.cancel")}
        </Button>
      </div>
    </div>
  );
};

type ChangedMeanwhileProps = {
  before: TimeReviewRowData;
  now: TimeReviewRowData;
  onContinue: () => void;
};

/** What the entry was when the reason was begun; the row shows what it is. */
const ChangedMeanwhile = ({
  before,
  now,
  onContinue,
}: ChangedMeanwhileProps) => {
  const t = useTranslations();
  const listDate = useListDate();
  const amount = reviewAmount(before);
  const isLoggedTimeChanged = before.durationMinutes !== now.durationMinutes;
  const was = [
    {
      changed: before.workspaceId !== now.workspaceId,
      label: t("common.matter"),
      value: before.matterName,
    },
    {
      changed: before.dateWorked !== now.dateWorked,
      label: t("common.date"),
      value: listDate(before.dateWorked),
    },
    {
      changed: before.narrative !== now.narrative,
      label: t("common.description"),
      value: before.narrative,
    },
    {
      changed: isLoggedTimeChanged,
      label: t("billing.duration"),
      value: formatMinutes(before.durationMinutes),
    },
    {
      // Billed time follows the logged one, which is said already.
      changed:
        !isLoggedTimeChanged && before.billedMinutes !== now.billedMinutes,
      label: t("billing.duration"),
      value: t("billing.approval.billedTotal", {
        duration: formatMinutes(before.billedMinutes),
      }),
    },
    {
      changed: before.billable !== now.billable,
      label: t(now.billable ? "billing.billable" : "billing.nonBillable"),
      value: t(before.billable ? "billing.billable" : "billing.nonBillable"),
    },
    {
      changed: amount !== reviewAmount(now) || before.currency !== now.currency,
      label: t("billing.amount"),
      value:
        amount === null ? null : formatCurrencyAmount(amount, before.currency),
    },
  ].filter(({ changed }) => changed);
  return (
    <div className="flex flex-col items-start gap-1 text-sm" role="status">
      <p>{t("billing.approval.returnRefusals.changed")}</p>
      {was.map(
        ({ label, value }) =>
          value !== null && (
            <p
              className="text-muted-foreground min-w-0 wrap-anywhere"
              key={label}
            >
              {t.rich("billing.approval.changedFrom", {
                field: label,
                value,
                bdi: (chunks) => <BidiText>{chunks}</BidiText>,
              })}
            </p>
          ),
      )}
      <Button onClick={onContinue} size="sm" variant="ghost">
        {t("billing.approval.goOnWithChange")}
      </Button>
    </div>
  );
};
