import { useTranslations } from "use-intl";

import { DecisionButton } from "@/features/time-review/decision-button";
import { hasLeft } from "@/features/time-review/review-choice.logic";
import type { TimeReview } from "@/features/time-review/use-time-review";
import type { TimeEntryReviewTarget } from "@/lib/workspaces/mutations/time-entries";

type ApproveChoiceProps = {
  review: TimeReview;
  rows: readonly TimeEntryReviewTarget[];
};

/**
 * The main button of a list: approves what is chosen, or the whole list while
 * nothing is. It is busy until the list is read again after an action, and
 * gone while every entry of the list is being returned.
 */
export const ApproveChoice = ({ review, rows }: ApproveChoiceProps) => {
  const t = useTranslations();
  const { choice, isChoicePending } = review;
  const target = review.targetsIn(rows);
  if (choice.type === "all" && rows.length > 0 && target.length === 0) {
    return null;
  }
  return (
    <DecisionButton
      disabled={target.length === 0}
      disabledReason={t(
        hasLeft(choice, rows)
          ? "billing.approval.choiceLeft"
          : "billing.quickEntry.changed",
      )}
      loading={isChoicePending}
      onDecide={() => review.approve(target)}
    >
      {t(
        choice.type === "all"
          ? "billing.approval.approveAll"
          : "billing.approval.approveSelected",
        { count: target.length },
      )}
    </DecisionButton>
  );
};
