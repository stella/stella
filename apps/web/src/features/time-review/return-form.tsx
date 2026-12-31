import { type ReactNode, useRef } from "react";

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
 * Why the entry goes back: its timekeeper reads the reason beside it. An entry
 * that changed meanwhile says what it was and what it is, and one press
 * returns it as it stands.
 */
export const ReturnForm = ({ draft, review, row }: ReturnFormProps) => {
  const t = useTranslations();
  const busy = review.isPending(row.id);
  // While a return is on its way, the version on screen is its own doing.
  const now = busy ? (draft.sent ?? draft.about) : row;
  // The version on screen when the press began. An entry that changes before
  // the press ends has not been seen: it shows its change and waits for the next.
  const pressedOn = useRef<TimeReviewRowData | null>(null);
  const beginPress = () => {
    pressedOn.current = row;
  };
  const endPress = () => {
    const seen = pressedOn.current;
    pressedOn.current = null;
    if (seen === null || seen.updatedAt === row.updatedAt) {
      review.returns.send(row, draft.comment);
    }
  };
  return (
    <div className="flex flex-col gap-3 pt-1">
      {isOutdated(draft, now) && (
        <ChangedMeanwhile before={draft.about} now={now} />
      )}
      <Input
        aria-label={t("billing.approval.returnComment")}
        autoFocus
        onChange={(event) => review.returns.write(row.id, event.target.value)}
        placeholder={t("billing.approval.returnComment")}
        value={draft.comment}
      />
      <div className="flex justify-end gap-2">
        <Button
          disabled={busy}
          disabledReason={t("common.saving")}
          onClick={() => review.returns.cancel(row.id)}
          size="sm"
          variant="ghost"
        >
          {t("common.cancel")}
        </Button>
        <DecisionButton
          disabled={draft.comment.trim() === ""}
          disabledReason={t("billing.approval.returnCommentRequired")}
          loading={busy}
          onDecide={endPress}
          onKeyDown={beginPress}
          onPointerDown={beginPress}
          variant="outline"
        >
          {t("billing.approval.return")}
        </DecisionButton>
      </div>
    </div>
  );
};

type ChangedMeanwhileProps = {
  before: TimeReviewRowData;
  now: TimeReviewRowData;
};

/** What the entry was when the reason was begun, and what it is. */
const ChangedMeanwhile = ({ before, now }: ChangedMeanwhileProps) => {
  const t = useTranslations();
  const listDate = useListDate();
  const isLoggedTimeChanged = before.durationMinutes !== now.durationMinutes;
  const pairOf = (read: (entry: TimeReviewRowData) => string | null) => ({
    before: read(before),
    now: read(now),
  });
  const changes = [
    { field: "matter", ...pairOf(({ matterName }) => matterName) },
    { field: "date", ...pairOf(({ dateWorked }) => listDate(dateWorked)) },
    {
      field: "logged",
      ...pairOf(({ durationMinutes }) => formatMinutes(durationMinutes)),
    },
    {
      field: "billed",
      ...pairOf(({ billedMinutes }) =>
        // Billed time follows the logged one, which is said already.
        isLoggedTimeChanged
          ? null
          : t("billing.approval.billedTotal", {
              duration: formatMinutes(billedMinutes),
            }),
      ),
    },
    {
      field: "billable",
      ...pairOf(({ billable }) =>
        t(billable ? "billing.billable" : "billing.nonBillable"),
      ),
    },
    {
      field: "amount",
      ...pairOf((entry) => {
        const amount = reviewAmount(entry);
        return amount === null
          ? null
          : formatCurrencyAmount(amount, entry.currency);
      }),
    },
  ].flatMap((change) =>
    change.before === null ||
    change.now === null ||
    change.before === change.now
      ? []
      : [{ field: change.field, before: change.before, now: change.now }],
  );
  const bdi = (chunks: ReactNode) => <BidiText>{chunks}</BidiText>;
  return (
    <div className="text-muted-foreground text-sm wrap-anywhere" role="status">
      {/* Each change keeps together; on a phone it takes a line of its own. */}
      <div className="flex flex-wrap gap-x-4">
        <span className="text-foreground font-medium">
          {t("billing.approval.entryChanged")}
        </span>
        {changes.map(({ field, before: was, now: is }) => (
          <span key={field}>
            {t.rich("billing.approval.changedTo", {
              before: was,
              now: is,
              bdi,
            })}
          </span>
        ))}
      </div>
      {before.narrative !== now.narrative && (
        // The row above shows the new words.
        <p>
          {t.rich("billing.approval.changedFrom", {
            field: t("common.description"),
            value: before.narrative,
            bdi,
          })}
        </p>
      )}
    </div>
  );
};
