import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";

import { hasLeft } from "@/features/time-review/review-choice.logic";
import type { TimeReview } from "@/features/time-review/use-time-review";
import type { TimeEntryReviewTarget } from "@/lib/workspaces/mutations/time-entries";

type ChoiceLeftProps = {
  review: TimeReview;
  rows: readonly TimeEntryReviewTarget[];
};

/** Said above a list whose chosen entries have all left it, with the way back. */
export const ChoiceLeft = ({ review, rows }: ChoiceLeftProps) => {
  const t = useTranslations();
  return hasLeft(review.choice, rows) && !review.isChoicePending ? (
    <div className="flex flex-wrap items-center gap-2 px-4 py-2">
      <p className="text-muted-foreground text-sm" role="status">
        {t("billing.approval.choiceLeft")}
      </p>
      <Button onClick={review.clear} size="sm" variant="ghost">
        {t("common.clearSelection")}
      </Button>
    </div>
  ) : null;
};
