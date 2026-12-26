import { useState } from "react";

import { useTranslations } from "use-intl";

import { Input } from "@stll/ui/input";

import { DecisionButton } from "@/features/time-review/decision-button";
import type { TimeReview } from "@/features/time-review/use-time-review";
import type { TimeEntryReviewTarget } from "@/lib/workspaces/mutations/time-entries";

type SelectionReason = {
  comment: string;
  /** The entries that were checked when it was begun. */
  about: ReadonlySet<string>;
};

/**
 * Returns the checked entries to their owners together, with one reason,
 * in one request per bounded batch. Shown only while entries are checked. The
 * reason belongs to the entries it was begun for: while none of them is
 * checked it is neither shown nor sent, so it never reaches someone it does
 * not speak of.
 */
export const ReturnSelected = ({
  review,
  selected,
}: {
  review: TimeReview;
  selected: readonly TimeEntryReviewTarget[];
}) => {
  const t = useTranslations();
  const [reason, setReason] = useState<SelectionReason | null>(null);
  if (selected.length === 0) {
    return null;
  }
  const own =
    reason !== null && selected.some(({ id }) => reason.about.has(id))
      ? reason
      : null;
  const comment = own?.comment ?? "";
  const write = (next: string) =>
    setReason(
      next === ""
        ? null
        : {
            comment: next,
            about: own?.about ?? new Set(selected.map(({ id }) => id)),
          },
    );
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Input
        aria-label={t("billing.approval.returnComment")}
        className="max-w-72"
        onChange={(event) => write(event.target.value)}
        placeholder={t("billing.approval.returnComment")}
        value={comment}
      />
      <DecisionButton
        disabled={comment.trim() === ""}
        disabledReason={t("billing.approval.returnCommentRequired")}
        loading={selected.some(({ id }) => review.isPending(id))}
        onDecide={() => review.returnToDraft(selected, comment)}
        variant="outline"
      >
        {t("billing.approval.returnSelected", { count: selected.length })}
      </DecisionButton>
    </div>
  );
};
