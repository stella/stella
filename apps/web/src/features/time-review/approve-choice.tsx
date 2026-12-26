import { useTranslations } from "use-intl";

import { DecisionButton } from "@/features/time-review/decision-button";
import { hasLeft, targetsOf } from "@/features/time-review/review-choice.logic";
import type { TimeReview } from "@/features/time-review/use-time-review";
import type { TimeEntryReviewTarget } from "@/lib/workspaces/mutations/time-entries";

type ApproveChoiceProps = {
  review: TimeReview;
  rows: readonly TimeEntryReviewTarget[];
};

/**
 * The main button of a list: approves what is chosen, or the whole list while
 * nothing is. It is busy until the list is read again after an action.
 */
export const ApproveChoice = ({ review, rows }: ApproveChoiceProps) => {
  const t = useTranslations();
  const { choice, isChoicePending } = review;
  const target = targetsOf(choice, rows);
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
