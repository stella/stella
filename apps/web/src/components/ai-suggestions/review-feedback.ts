import { panic } from "better-result";
import type { useTranslations } from "use-intl";

import { stellaToast } from "@stll/ui/toast";

import {
  findActiveDocxKey,
  readActiveDocx,
  useActiveDocxStore,
} from "@/components/ai-suggestions/active-docx-store";
import { ACCEPTED_IN_DRAFT_KEYS } from "@/components/ai-suggestions/review-bar.logic";
import type {
  DocxWriteResult,
  SkippedApplyFeedback,
} from "@/components/ai-suggestions/review-change-resolution.logic";
import { notifyDraftNotOpened } from "@/components/docx/docx-edit-mode-notice";
import { detached } from "@/lib/detached";
import { notifyUserProblem } from "@/lib/errors/user-toast";

/** A clause stands in the document: found there by its accept, or left there by
 *  its rejection. */
type StandingClauseFeedback = "already-there" | "still-there";

export type ReviewFeedback =
  DocxWriteResult | SkippedApplyFeedback | StandingClauseFeedback;

type Translate = ReturnType<typeof useTranslations<never>>;

/** One toast for a batch: the one with the lowest rank. */
type ReviewNotice = { rank: number; show: () => void };
const DRAFT_NOTICE_RANK = 3;

type NotifyReviewFeedbackOptions = {
  /** The document the results are about. */
  entityId: string;
  t: Translate;
};

/** Opens the draft where the document is open; elsewhere only says it. Said
 *  once until the document or its draft is opened again: whoever rejects ten
 *  clauses one by one has read it. */
const showDraftNotice = ({ entityId, t }: NotifyReviewFeedbackOptions) => {
  const { markToldOfDraft, toldOfDraft } = useActiveDocxStore.getState();
  if (toldOfDraft.has(entityId)) {
    return;
  }
  markToldOfDraft(entityId);
  const add = (action?: { label: string; onClick: () => void }) =>
    stellaToast.add({
      title: t("docxReview.draftMayContainText"),
      type: "warning",
      action,
    });
  const fileKey = findActiveDocxKey(entityId);
  if (fileKey === null || readActiveDocx(fileKey)?.editable === true) {
    add();
    return;
  }
  const openDraft = async () => {
    // Another file of the document can be the one open by now.
    const docx = readActiveDocx(fileKey);
    if (docx === undefined) {
      add();
      return;
    }
    const editMode = await docx.requestEditMode();
    if (editMode.type === "blocked") {
      notifyDraftNotOpened(editMode.reason, t);
    }
  };
  add({
    label: t("docxReview.openDraft"),
    onClick: () => {
      detached(openDraft(), "review-feedback.open-draft");
    },
  });
};

const noticeFor = (
  result: ReviewFeedback,
  options: NotifyReviewFeedbackOptions,
): ReviewNotice | null => {
  const { t } = options;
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
    case "maybe-in-draft":
      return {
        rank: DRAFT_NOTICE_RANK,
        show: () => showDraftNotice(options),
      };
    case "outdated":
      return { rank: 4, show: warn(t("docxReview.suggestionOutOfDate")) };
    case "not-applied":
    case "session_ended":
      return { rank: 5, show: warn(t("docxReview.notApplied")) };
    case "applied_by_other":
      return { rank: 6, show: warn(t(ACCEPTED_IN_DRAFT_KEYS.other)) };
    case "held_in_draft":
      return { rank: 6, show: warn(t(ACCEPTED_IN_DRAFT_KEYS.self)) };
    case "decided":
    case "not_found":
      return { rank: 7, show: warn(t("docxReview.staleResolution")) };
    case "already-there":
      return {
        rank: 8,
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

/** Shows one toast for a batch of results, a failed write first. A failure says
 *  nothing of the draft of another suggestion, whose rejection is stored: that
 *  one is told of beside it. */
export const notifyReviewFeedback = (
  results: readonly ReviewFeedback[],
  options: NotifyReviewFeedbackOptions,
) => {
  const notices = results
    .map((result) => noticeFor(result, options))
    .filter((notice) => notice !== null)
    .toSorted((a, b) => a.rank - b.rank);
  const first = notices.at(0);
  first?.show();
  notices
    .find((notice) => notice !== first && notice.rank === DRAFT_NOTICE_RANK)
    ?.show();
};
