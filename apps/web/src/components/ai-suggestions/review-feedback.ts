import { panic } from "better-result";
import type { useTranslations } from "use-intl";

import { stellaToast } from "@stll/ui/toast";

import { ACCEPTED_IN_DRAFT_KEYS } from "@/components/ai-suggestions/review-bar.logic";
import type {
  DocxWriteResult,
  SkippedApplyFeedback,
} from "@/components/ai-suggestions/review-change-resolution.logic";
import { notifyUserProblem } from "@/lib/errors/user-toast";

/** A clause stands in the document: found there by its accept, or left there by
 *  its rejection. */
type StandingClauseFeedback = "already-there" | "still-there";

export type ReviewFeedback =
  DocxWriteResult | SkippedApplyFeedback | StandingClauseFeedback;

type Translate = ReturnType<typeof useTranslations<never>>;

/** One toast for a batch: the one with the lowest rank. */
type ReviewNotice = { rank: number; show: () => void };

const noticeFor = (
  result: ReviewFeedback,
  t: Translate,
): ReviewNotice | null => {
  const warn = (title: string) => () => {
    stellaToast.add({ title, type: "warning" });
  };
  switch (result) {
    case "synced":
    case "already_open":
      return null;
    case "failed":
      return {
        rank: 0,
        show: () =>
          notifyUserProblem("reported", t("docxReview.persistFailed")),
      };
    case "pending-limit":
      return {
        rank: 1,
        show: () =>
          notifyUserProblem("expected", t("docxReview.pendingLimitReached")),
      };
    case "still-there":
      return { rank: 2, show: warn(t("docxReview.standingClauseStays")) };
    case "outdated":
      return { rank: 3, show: warn(t("docxReview.suggestionOutOfDate")) };
    case "not-applied":
    case "session_ended":
      return { rank: 4, show: warn(t("docxReview.notApplied")) };
    case "applied_by_other":
      return { rank: 5, show: warn(t(ACCEPTED_IN_DRAFT_KEYS.other)) };
    case "held_in_draft":
      return { rank: 5, show: warn(t(ACCEPTED_IN_DRAFT_KEYS.self)) };
    case "decided":
    case "not_found":
      return { rank: 6, show: warn(t("docxReview.staleResolution")) };
    case "already-there":
      return {
        rank: 7,
        show: () => {
          stellaToast.add({
            title: t("docxReview.standingClauseKept"),
            type: "info",
          });
        },
      };
    default:
      result satisfies never;
      return panic(`Unhandled review result: ${String(result)}`);
  }
};

/** Shows at most one toast for a batch of results, a failed write first. */
export const notifyReviewFeedback = (
  results: readonly ReviewFeedback[],
  t: Translate,
) => {
  results
    .map((result) => noticeFor(result, t))
    .filter((notice) => notice !== null)
    .toSorted((a, b) => a.rank - b.rank)
    .at(0)
    ?.show();
};
