import type { QueryClient } from "@tanstack/react-query";
import { panic, Result } from "better-result";
import type { useTranslations } from "use-intl";

import { rejectPendingDocxSuggestionsRequest } from "@/components/ai-suggestions/docx-suggestion-persistence";
import { settleRefusedSuggestions } from "@/components/ai-suggestions/review-change-resolution.logic";
import { notifyReviewFeedback } from "@/components/ai-suggestions/review-feedback";
import { useReviewStore } from "@/components/ai-suggestions/review-store";
import { getAnalytics } from "@/lib/analytics/provider";
import { notifyUserError } from "@/lib/errors/user-toast";
import type { RefusedSuggestion } from "@/lib/workspaces/queries/docx-suggestion-answers.logic";

type RejectPendingReviewOptions = {
  queryClient: QueryClient;
  /** Whose rows in the review list are rejected. */
  reviewEntityId: string;
  /** Where persisted rows are stored; null for a document outside a matter. */
  file: { workspaceId: string; entityId: string } | null;
  settleWrites: () => Promise<void>;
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
  t,
}: RejectPendingReviewOptions): Promise<boolean> => {
  const refusals: RefusedSuggestion[] = [];
  const notifyRefusals = () =>
    notifyReviewFeedback(
      refusals.map(({ reason }) => reason),
      t,
    );
  for (;;) {
    await settleWrites();
    const session = useReviewStore.getState().sessions[reviewEntityId];
    if (session === undefined) {
      notifyRefusals();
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
      settleRefusedSuggestions(reviewEntityId, rejected.value.refused);
      for (const refusal of rejected.value.refused) {
        refused.add(refusal.id);
        refusals.push(refusal);
      }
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
      notifyRefusals();
      return true;
    }
  }
};
