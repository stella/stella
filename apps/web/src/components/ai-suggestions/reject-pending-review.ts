import type { QueryClient } from "@tanstack/react-query";
import { panic, Result } from "better-result";
import type { useTranslations } from "use-intl";

import type { DocxEditorRef } from "@stll/folio-react";

import { rejectPendingDocxSuggestionsRequest } from "@/components/ai-suggestions/docx-suggestion-persistence";
import { readStanding } from "@/components/ai-suggestions/review-change-apply.logic";
import {
  draftNoticeOf,
  findShownDraft,
  settleDraftNotice,
  settleRefusedSuggestions,
} from "@/components/ai-suggestions/review-change-resolution.logic";
import { notifyReviewFeedback } from "@/components/ai-suggestions/review-feedback";
import type { ReviewFeedback } from "@/components/ai-suggestions/review-feedback";
import { useReviewStore } from "@/components/ai-suggestions/review-store";
import { getAnalytics } from "@/lib/analytics/provider";
import { notifyUserError } from "@/lib/errors/user-toast";

type RejectPendingReviewOptions = {
  queryClient: QueryClient;
  /** Whose rows in the review list are rejected. */
  reviewEntityId: string;
  /** Where persisted rows are stored; null for a document outside a matter. */
  file: { workspaceId: string; entityId: string } | null;
  settleWrites: () => Promise<void>;
  /** The editor that shows the document, when one does. */
  readEditor: () => DocxEditorRef | null;
  t: ReturnType<typeof useTranslations<never>>;
};

/**
 * Reject every row still pending once the session's writes settle, and repeat
 * until a pass finds none: settling can persist rows (a create lands) or put
 * rows back to pending (the server refused an accept). A row decided elsewhere
 * moves there. Returns false when a write failed.
 */
export const rejectPendingReview = async ({
  queryClient,
  reviewEntityId,
  file,
  settleWrites,
  readEditor,
  t,
}: RejectPendingReviewOptions): Promise<boolean> => {
  const feedback: ReviewFeedback[] = [];
  const notifyFeedback = () =>
    notifyReviewFeedback(feedback, { entityId: reviewEntityId, t });
  for (;;) {
    await settleWrites();
    const session = useReviewStore.getState().sessions[reviewEntityId];
    if (session === undefined) {
      notifyFeedback();
      return true;
    }
    const pendingItems = session.filter((item) => item.status === "pending");
    const persistedIds = pendingItems.flatMap((item) =>
      item.persisted === true ? [item.id] : [],
    );
    const refused = new Set<string>();
    if (persistedIds.length > 0) {
      if (file === null) {
        panic("Persisted DOCX suggestions require a workspace file");
      }
      const draftNotice = draftNoticeOf({
        // Said below, in the same notice.
        isStanding: false,
        shownDraft: findShownDraft(reviewEntityId, readEditor()),
      });
      const rejected = await rejectPendingDocxSuggestionsRequest({
        queryClient,
        ...file,
        suggestionIds: persistedIds,
      });
      if (Result.isError(rejected)) {
        getAnalytics().captureError(rejected.error, {
          fingerprintKey:
            "FileChatOverlayInner.rejectPendingReviewRows:failure",
          scope: {
            type: "handler",
            handlerId: "FileChatOverlayInner.rejectPendingReviewRows:failure",
          },
        });
        notifyUserError(rejected.error, t("docxReview.persistFailed"));
        return false;
      }
      feedback.push(settleDraftNotice(rejected.value.landed, draftNotice));
      settleRefusedSuggestions(reviewEntityId, rejected.value.refused);
      for (const refusal of rejected.value.refused) {
        refused.add(refusal.id);
        feedback.push(refusal.reason);
      }
    }
    const editor = readEditor();
    if (
      editor !== null &&
      readStanding({
        editor,
        changes: pendingItems.flatMap((item) =>
          refused.has(item.id) ? [] : [[item]],
        ),
        listed: session,
      }).size > 0
    ) {
      feedback.push("still-there");
    }
    // Mirror the server before the rotation resets the session, so a handoff
    // that fails afterwards leaves no rejected row actionable. Unpersisted
    // rows never reached the server and are dropped with the session.
    useReviewStore.getState().setStatusBatch(
      reviewEntityId,
      pendingItems.flatMap(({ id }) => (refused.has(id) ? [] : [id])),
      "rejected",
    );
    if (persistedIds.length === 0) {
      notifyFeedback();
      return true;
    }
  }
};
